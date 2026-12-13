import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOwnProxy, type OwnProxy } from './proxy.js';

/**
 * Прокси под настоящим `sandbox-exec` (задача 12.3): Node 22 в профиле с запретом по умолчанию и сетью только на
 * `localhost:<порт прокси>` и `localhost:<порт заглушки хоста>`. Апстрим внедрён (`connect` ведёт на местный TLS-сервер
 * с сертификатом на выдуманное имя), интернет не нужен. Только darwin; внутри чужой песочницы `sandbox-exec` не стартует
 * (`sandbox_apply: Operation not permitted`) — тогда тесты пропускаются с причиной.
 */

const run = promisify(execFile);
const DOMAIN = 'api.example.test';
const PUBLIC = '93.184.215.14';

// Минимальный профиль по образцу `docs/audits/2026-12-11/own-sandbox-12.0/parley-own.sb`: чтение открыто (оно здесь не
// предмет проверки), запись — только `/dev/null`, сеть наружу — только два порта на `localhost`. DNS (mDNSResponder) не
// разрешён: имя вне прокси не разрешится.
const PROFILE = `(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow sysctl-read)
(allow file-read*)
(allow file-write-data (literal "/dev/null"))
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.logd")
  (global-name "com.apple.bsd.dirhelper"))
(allow network-outbound (remote ip (string-append "localhost:" (param "HOST_PORT"))))
(allow network-outbound (remote ip (string-append "localhost:" (param "PROXY_PORT"))))
`;

// Печатает итог `fetch` одной строкой JSON: статус и тело или код ошибки.
const FETCH = `fetch(process.argv[1]).then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.text() })),
  (e) => console.log(JSON.stringify({ error: String(e.cause?.code ?? e.cause?.message ?? e.message) })))`;

type FetchResult = { status?: number; body?: string; error?: string };

let dir: string;
let profilePath: string;
let certPath: string;
let proxy: OwnProxy;
let upstream: https.Server;
let upstreamPort: number;
let hostStub: http.Server;
let hostPort: number;
let hostHits = 0;
const connects: Array<{ port: number; address: string }> = [];
const proxyLog: string[] = [];
let skipReason: string | null = null;

const listen = async (server: net.Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
};
const close = (server: net.Server) =>
  new Promise<void>((resolve) => {
    (server as http.Server).closeAllConnections?.();
    server.close(() => resolve());
  });

/** Node под профилем с чистым окружением: только то, что передал тест. */
async function sandboxedFetch(url: string, env: Record<string, string>): Promise<FetchResult> {
  const { stdout } = await run(
    '/usr/bin/sandbox-exec',
    [
      '-f',
      profilePath,
      '-D',
      `PROXY_PORT=${proxy.port}`,
      '-D',
      `HOST_PORT=${hostPort}`,
      process.execPath,
      '-e',
      FETCH,
      url,
    ],
    {
      env: { PATH: '/usr/bin:/bin', HOME: dir, NODE_EXTRA_CA_CERTS: certPath, ...env },
      timeout: 30_000,
    },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as FetchResult;
}
const proxyEnv = () => {
  const address = `http://127.0.0.1:${proxy.port}`;
  return { HTTPS_PROXY: address, HTTP_PROXY: address, https_proxy: address, http_proxy: address };
};

describe.runIf(process.platform === 'darwin')('startOwnProxy под sandbox-exec (darwin)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'parley-own-proxy-'));
    profilePath = path.join(dir, 'proxy-test.sb');
    writeFileSync(profilePath, PROFILE);
    certPath = path.join(dir, 'upstream-cert.pem');
    const keyPath = path.join(dir, 'upstream-key.pem');
    await run('/usr/bin/openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '2',
      '-subj',
      `/CN=${DOMAIN}`,
      '-addext',
      `subjectAltName=DNS:${DOMAIN}`,
    ]);
    upstream = https.createServer(
      { key: readFileSync(keyPath), cert: readFileSync(certPath) },
      (_req, res) => res.end('upstream-ok'),
    );
    upstreamPort = await listen(upstream);
    hostStub = http.createServer((_req, res) => {
      hostHits += 1;
      res.end('host-ok');
    });
    hostPort = await listen(hostStub);
    proxy = await startOwnProxy({
      domains: [DOMAIN],
      lookup: async () => [{ address: PUBLIC, family: 4 }],
      connect: (port, address) => {
        connects.push({ port, address });
        return net.connect({ host: '127.0.0.1', port: upstreamPort });
      },
      log: (line) => proxyLog.push(line),
    });
    try {
      await run('/usr/bin/sandbox-exec', [
        '-f',
        profilePath,
        '-D',
        'PROXY_PORT=1',
        '-D',
        'HOST_PORT=2',
        '/usr/bin/true',
      ]);
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? '');
      if (!/sandbox_apply: Operation not permitted/.test(stderr)) throw error;
      skipReason =
        'already inside another sandbox: sandbox-exec reports sandbox_apply: Operation not permitted';
    }
  }, 60_000);

  afterAll(async () => {
    await proxy?.close();
    if (upstream) await close(upstream);
    if (hostStub) await close(hostStub);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const guard = (ctx: { skip: () => void }) => {
    if (skipReason === null) return;
    console.warn(`skipped: ${skipReason}`);
    ctx.skip();
  };

  it('fetch с HTTPS_PROXY и NODE_USE_ENV_PROXY=1 идёт через прокси до внедрённого апстрима', async (ctx) => {
    guard(ctx);
    const before = connects.length;
    const result = await sandboxedFetch(`https://${DOMAIN}/`, {
      ...proxyEnv(),
      NODE_USE_ENV_PROXY: '1',
    });
    expect(result).toEqual({ status: 200, body: 'upstream-ok' });
    expect(connects.slice(before)).toEqual([{ port: 443, address: PUBLIC }]);
    expect(proxyLog).toContain(`tunnel ${DOMAIN}:443 -> ${PUBLIC}:443`);
  });

  it('без NODE_USE_ENV_PROXY fetch прокси не берёт и до апстрима не доходит', async (ctx) => {
    guard(ctx);
    const before = { connects: connects.length, refusals: proxy.refusals().length };
    const result = await sandboxedFetch(`https://${DOMAIN}/`, proxyEnv());
    // Факт: Node 22 без NODE_USE_ENV_PROXY разрешает имя сам, а DNS в профиле закрыт.
    expect(result.status).toBeUndefined();
    expect(result.error).toBe('ENOTFOUND');
    expect(connects.length).toBe(before.connects);
    expect(proxy.refusals().length).toBe(before.refusals);
  });

  it('с NO_PROXY запрос на 127.0.0.1:<порт хоста> доходит до заглушки мимо прокси', async (ctx) => {
    guard(ctx);
    const before = proxy.refusals().length;
    const result = await sandboxedFetch(`http://127.0.0.1:${hostPort}/`, {
      ...proxyEnv(),
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
    });
    expect(result).toEqual({ status: 200, body: 'host-ok' });
    expect(proxy.refusals().length).toBe(before);
  });

  it('без NO_PROXY fetch уходит в прокси: CONNECT на 127.0.0.1 получает 403, до заглушки не доходит', async (ctx) => {
    guard(ctx);
    const hits = hostHits;
    const result = await sandboxedFetch(`http://127.0.0.1:${hostPort}/`, {
      ...proxyEnv(),
      NODE_USE_ENV_PROXY: '1',
    });
    // Факт: Node 22 с NODE_USE_ENV_PROXY и для http:// открывает туннель CONNECT, а не шлёт GET в абсолютной форме;
    // прокси отвечает 403 (ip-literal), fetch видит это как ошибку соединения, а не как ответ 403.
    expect(result.status).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(hostHits).toBe(hits);
    expect(proxy.refusals().at(-1)).toMatchObject({
      target: `127.0.0.1:${hostPort}`,
      reason: 'ip-literal',
    });
  });

  it('curl без NO_PROXY шлёт обычный HTTP в прокси и получает ответ 403; с NO_PROXY доходит до заглушки', async (ctx) => {
    guard(ctx);
    const curl = async (env: Record<string, string>) =>
      (
        await run(
          '/usr/bin/sandbox-exec',
          [
            '-f',
            profilePath,
            '-D',
            `PROXY_PORT=${proxy.port}`,
            '-D',
            `HOST_PORT=${hostPort}`,
            '/usr/bin/curl',
            '-s',
            '-m',
            '10',
            '-w',
            ' code=%{http_code}',
            `http://127.0.0.1:${hostPort}/`,
          ],
          { env: { PATH: '/usr/bin:/bin', HOME: dir, ...env }, timeout: 30_000 },
        )
      ).stdout;
    const hits = hostHits;
    expect(await curl(proxyEnv())).toMatch(/ code=403$/);
    expect(hostHits).toBe(hits);
    expect(proxy.refusals().at(-1)).toMatchObject({
      target: `http://127.0.0.1:${hostPort}`,
      reason: 'plain-http',
    });
    expect(
      await curl({
        ...proxyEnv(),
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      }),
    ).toBe('host-ok code=200');
    expect(hostHits).toBe(hits + 1);
  });

  it('домен не из списка через прокси — 403, до апстрима не доходит', async (ctx) => {
    guard(ctx);
    const before = connects.length;
    const result = await sandboxedFetch('https://other.example.test/', {
      ...proxyEnv(),
      NODE_USE_ENV_PROXY: '1',
    });
    expect(result.status).toBeUndefined();
    expect(result.error).toBeDefined();
    expect(connects.length).toBe(before);
    expect(proxy.refusals().at(-1)).toMatchObject({
      target: 'other.example.test:443',
      reason: 'domain',
    });
  });

  it('профиль не пускает на другой местный порт; контроль: без песочницы тот же порт отвечает', async (ctx) => {
    guard(ctx);
    const inside = await sandboxedFetch(`https://127.0.0.1:${upstreamPort}/`, {});
    expect(inside.status).toBeUndefined();
    expect(inside.error).toBeDefined();
    const outside = await new Promise<number>((resolve, reject) => {
      const req = https.get(
        {
          host: '127.0.0.1',
          port: upstreamPort,
          path: '/',
          servername: DOMAIN,
          ca: readFileSync(certPath),
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once('error', reject);
    });
    expect(outside).toBe(200);
  });
});
