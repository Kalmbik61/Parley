import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isBlockedAddress,
  OWN_PROXY_REFUSALS_LIMIT,
  OwnProxyConfigError,
  startOwnProxy,
  type OwnProxy,
  type OwnProxyOptions,
  type ProxyConnect,
  type ProxyLookup,
} from './proxy.js';

// Тесты без интернета: `lookup` отвечает выдуманными адресами, `connect` вместо адреса апстрима ведёт на местное эхо.
const PUBLIC = '93.184.215.14';

let echo: net.Server;
let echoPort: number;
let echoSockets: Set<net.Socket>;
let proxy: OwnProxy | undefined;
let connects: Array<{ port: number; address: string }>;
let lookups: string[];

const fakeConnect: ProxyConnect = (port, address) => {
  connects.push({ port, address });
  return net.connect({ host: '127.0.0.1', port: echoPort });
};
const lookupOf =
  (...answers: string[][]): ProxyLookup =>
  async (hostname) => {
    lookups.push(hostname);
    const answer = answers[Math.min(lookups.length - 1, answers.length - 1)] ?? [];
    return answer.map((address) => ({ address, family: net.isIP(address) }));
  };

async function start(options: Partial<OwnProxyOptions> = {}): Promise<OwnProxy> {
  proxy = await startOwnProxy({
    domains: ['api.example.com'],
    lookup: lookupOf([PUBLIC]),
    connect: fakeConnect,
    ...options,
  });
  return proxy;
}

interface ConnectReply {
  status: number;
  headers: string;
  socket: net.Socket;
  rest: Buffer;
}
/** Сырой CONNECT: ответ прокси до пустой строки и сокет туннеля. `early` уходит в той же записи, что и запрос. */
function connectThrough(port: number, target: string, early = ''): Promise<ConnectReply> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.off('data', onData);
      const headers = buffer.subarray(0, end).toString('latin1');
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(headers)?.[1] ?? 0);
      resolve({ status, headers, socket, rest: buffer.subarray(end + 4) });
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.once('close', () =>
      reject(new Error(`closed before a reply: ${buffer.toString('latin1')}`)),
    );
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${early}`);
  });
}
function readExactly(
  socket: net.Socket,
  length: number,
  already: Buffer = Buffer.alloc(0),
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = already;
    const check = () => {
      if (buffer.length < length) return;
      socket.off('data', onData);
      resolve(buffer.subarray(0, length).toString());
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      check();
    };
    socket.on('data', onData);
    socket.once('error', reject);
    check();
  });
}
async function expectRefused(port: number, target: string, reason: string) {
  const reply = await connectThrough(port, target);
  expect(reply.status, target).toBe(403);
  expect(reply.headers).toContain(`X-Parley-Reason: ${reason}`);
  reply.socket.destroy();
}
const closedSocket = (socket: net.Socket) =>
  new Promise<void>((resolve) =>
    socket.destroyed ? resolve() : socket.once('close', () => resolve()),
  );

beforeEach(async () => {
  connects = [];
  lookups = [];
  echoSockets = new Set();
  echo = net.createServer((socket) => {
    echoSockets.add(socket);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
  echoPort = (echo.address() as net.AddressInfo).port;
});
afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  for (const socket of echoSockets) socket.destroy();
  await new Promise<void>((resolve) => echo.close(() => resolve()));
});

describe('startOwnProxy: домены', () => {
  it('разрешённый домен: туннель до апстрима по адресу из lookup, данные в обе стороны', async () => {
    const { port } = await start();
    const reply = await connectThrough(port, 'api.example.com:443');
    expect(reply.status).toBe(200);
    reply.socket.write('ping-pong');
    expect(await readExactly(reply.socket, 9, reply.rest)).toBe('ping-pong');
    expect(lookups).toEqual(['api.example.com']);
    expect(connects).toEqual([{ port: 443, address: PUBLIC }]);
    reply.socket.destroy();
  });

  it('регистр и завершающая точка не важны', async () => {
    const { port } = await start({ domains: ['API.Example.com.'] });
    const reply = await connectThrough(port, 'Api.EXAMPLE.com.:443');
    expect(reply.status).toBe(200);
    expect(lookups).toEqual(['api.example.com']);
    reply.socket.destroy();
  });

  it('данные, пришедшие вместе с CONNECT, уходят апстриму', async () => {
    const { port } = await start();
    const reply = await connectThrough(port, 'api.example.com:443', 'early');
    expect(reply.status).toBe(200);
    expect(await readExactly(reply.socket, 5, reply.rest)).toBe('early');
    reply.socket.destroy();
  });

  it('чужой домен, поддомен и родительский домен не из списка — 403 domain, без DNS', async () => {
    const { port } = await start();
    await expectRefused(port, 'evil.example.org:443', 'domain');
    await expectRefused(port, 'www.api.example.com:443', 'domain');
    await expectRefused(port, 'example.com:443', 'domain');
    await expectRefused(port, 'localhost:443', 'domain');
    expect(lookups).toEqual([]);
    expect(connects).toEqual([]);
    expect(proxy!.refusals().map((r) => [r.target, r.reason])).toEqual([
      ['evil.example.org:443', 'domain'],
      ['www.api.example.com:443', 'domain'],
      ['example.com:443', 'domain'],
      ['localhost:443', 'domain'],
    ]);
  });

  it('порт не 443 у домена из списка — 403 port', async () => {
    const { port } = await start();
    await expectRefused(port, 'api.example.com:8443', 'port');
    await expectRefused(port, 'api.example.com:80', 'port');
    expect(connects).toEqual([]);
  });

  it('негодная цель — 403 bad-target', async () => {
    const { port } = await start();
    await expectRefused(port, 'api.example.com:0443', 'bad-target');
    await expectRefused(port, 'api.example.com:70000', 'bad-target');
    await expectRefused(port, 'api.example.com', 'bad-target');
    await expectRefused(port, 'api_example..com:443', 'bad-target');
    await expectRefused(port, `${'a'.repeat(300)}.com:443`, 'bad-target');
    expect(lookups).toEqual([]);
  });
});

describe('startOwnProxy: IP-литералы и адрес провайдера', () => {
  const literals = [
    '1.1.1.1:443',
    '[2606:4700::1111]:443',
    '[::ffff:127.0.0.1]:443',
    '[::1]:443',
    '[1.1.1.1]:443',
    '2130706433:443',
    '0x7f.1:443',
    '127.1:443',
    '0177.0.0.1:443',
    '127.000.000.001:443',
    '0x7f000001:443',
  ];
  it.each(literals)('%s — 403 ip-literal', async (target) => {
    const { port } = await start();
    await expectRefused(port, target, 'ip-literal');
    expect(lookups).toEqual([]);
    expect(connects).toEqual([]);
  });

  it('IPv4 провайдера: ровно этот адрес и порт проходят без DNS, остальное — отказ', async () => {
    // 203.0.113.7 = 3405803783
    const { port } = await start({ provider: new URL('https://203.0.113.7:8443/v1') });
    const reply = await connectThrough(port, '203.0.113.7:8443');
    expect(reply.status).toBe(200);
    reply.socket.destroy();
    expect(connects).toEqual([{ port: 8443, address: '203.0.113.7' }]);
    await expectRefused(port, '203.0.113.7:443', 'port');
    await expectRefused(port, '203.0.113.8:8443', 'ip-literal');
    await expectRefused(port, '3405803783:8443', 'ip-literal');
    await expectRefused(port, '[::ffff:203.0.113.7]:8443', 'ip-literal');
    expect(lookups).toEqual([]);
  });

  it('IPv6 провайдера сверяется в канонической записи; порт по умолчанию 443', async () => {
    const { port } = await start({ provider: new URL('https://[2001:DB8:0::10]/') });
    const reply = await connectThrough(port, '[2001:db8::0:10]:443');
    expect(reply.status).toBe(200);
    reply.socket.destroy();
    expect(connects).toEqual([{ port: 443, address: '2001:db8::10' }]);
    await expectRefused(port, '[2001:db8::11]:443', 'ip-literal');
    await expectRefused(port, '[2001:db8::10]:8443', 'port');
  });

  it('домен провайдера добавляется со своим портом', async () => {
    const { port } = await start({ provider: new URL('https://LLM.example.net:9443/api') });
    const reply = await connectThrough(port, 'llm.example.net:9443');
    expect(reply.status).toBe(200);
    reply.socket.destroy();
    await expectRefused(port, 'llm.example.net:443', 'port');
    const plain = await connectThrough(port, 'api.example.com:443');
    expect(plain.status).toBe(200);
    plain.socket.destroy();
    await expectRefused(port, 'api.example.com:9443', 'port');
  });

  it('домен провайдера без порта — 443', async () => {
    const { port } = await start({ domains: [], provider: new URL('https://llm.example.net') });
    const reply = await connectThrough(port, 'llm.example.net:443');
    expect(reply.status).toBe(200);
    reply.socket.destroy();
  });

  it.each([
    'http://127.0.0.1:4000',
    'https://localhost:4000',
    'http://[::1]:4000',
    'http://LOCALHOST:4000',
  ])('местный адрес провайдера %s прокси не обслуживает', async (address) => {
    const { port } = await start({ provider: new URL(address) });
    await expectRefused(port, '127.0.0.1:4000', 'ip-literal');
    await expectRefused(port, '[::1]:4000', 'ip-literal');
    await expectRefused(port, 'localhost:4000', 'domain');
    expect(connects).toEqual([]);
  });

  it('открытый http не на локальном адресе и чужие схемы — ошибка при старте с причиной', async () => {
    await expect(start({ provider: new URL('http://llm.example.net:8080') })).rejects.toThrow(
      /plain http/,
    );
    await expect(start({ provider: new URL('http://10.0.0.5:8080') })).rejects.toBeInstanceOf(
      OwnProxyConfigError,
    );
    await expect(start({ provider: new URL('ftp://llm.example.net') })).rejects.toThrow(
      /not supported/,
    );
  });

  it('IP или негодное имя в списке доменов — ошибка при старте', async () => {
    await expect(start({ domains: ['1.2.3.4'] })).rejects.toBeInstanceOf(OwnProxyConfigError);
    await expect(start({ domains: ['2130706433'] })).rejects.toBeInstanceOf(OwnProxyConfigError);
    await expect(start({ domains: ['exa mple.com'] })).rejects.toBeInstanceOf(OwnProxyConfigError);
    await expect(start({ domains: ['*.example.com'] })).rejects.toBeInstanceOf(OwnProxyConfigError);
  });
});

describe('startOwnProxy: адрес, в который разрешилось имя', () => {
  it.each([
    ['10.0.0.5'],
    ['127.0.0.1'],
    ['0.0.0.0'],
    ['169.254.169.254'],
    ['224.0.0.1'],
    ['::1'],
    ['fd00::1'],
    ['fe80::1%en0'],
    ['::ffff:192.168.1.1'],
    ['::ffff:7f00:1'],
    ['64:ff9b::7f00:1'],
    ['64:ff9b:1::a00:5'],
    ['2002:a9fe:a9fe::1'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2'],
  ])('%s — 403 private-address', async (address) => {
    const { port } = await start({ lookup: lookupOf([address]) });
    await expectRefused(port, 'api.example.com:443', 'private-address');
    expect(connects).toEqual([]);
  });

  it('сеть DNS64: синтезированный адрес публичного IPv4 проходит', async () => {
    const { port } = await start({ lookup: lookupOf(['64:ff9b::808:808']) });
    const reply = await connectThrough(port, 'api.example.com:443');
    expect(reply.status).toBe(200);
    reply.socket.destroy();
    expect(connects).toEqual([{ port: 443, address: '64:ff9b::808:808' }]);
  });

  it('хоть один частный адрес среди ответов — отказ', async () => {
    const { port } = await start({ lookup: lookupOf([PUBLIC, '192.168.0.10']) });
    await expectRefused(port, 'api.example.com:443', 'private-address');
    expect(connects).toEqual([]);
  });

  it('имя разрешается один раз: соединение идёт на адрес первого ответа, а не повторного', async () => {
    // Второй ответ того же lookup указал бы на петлю (DNS rebinding): прокси не должен его спрашивать.
    const { port } = await start({ lookup: lookupOf([PUBLIC], ['127.0.0.1']) });
    const reply = await connectThrough(port, 'api.example.com:443');
    expect(reply.status).toBe(200);
    reply.socket.destroy();
    expect(lookups).toEqual(['api.example.com']);
    expect(connects).toEqual([{ port: 443, address: PUBLIC }]);
  });

  it('ошибка DNS, пустой ответ и не-IP в ответе — 403 dns', async () => {
    const failing: ProxyLookup = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    };
    let p = await start({ lookup: failing });
    await expectRefused(p.port, 'api.example.com:443', 'dns');
    await p.close();
    p = await start({ lookup: lookupOf([]) });
    await expectRefused(p.port, 'api.example.com:443', 'dns');
    await p.close();
    p = await start({ lookup: lookupOf(['api.example.com']) });
    await expectRefused(p.port, 'api.example.com:443', 'dns');
    expect(connects).toEqual([]);
  });

  it('апстрим не отвечает — 502, это не отказ политики', async () => {
    const dead = net.createServer();
    await new Promise<void>((resolve) => dead.listen(0, '127.0.0.1', resolve));
    const deadPort = (dead.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => dead.close(() => resolve()));
    const { port } = await start({
      connect: () => net.connect({ host: '127.0.0.1', port: deadPort }),
    });
    const reply = await connectThrough(port, 'api.example.com:443');
    expect(reply.status).toBe(502);
    reply.socket.destroy();
    expect(proxy!.refusals()).toEqual([]);
  });
});

describe('isBlockedAddress: края диапазонов', () => {
  it.each([
    ['0.0.0.0', true],
    ['0.255.255.255', true],
    ['1.0.0.0', false],
    ['9.255.255.255', false],
    ['10.0.0.0', true],
    ['10.255.255.255', true],
    ['11.0.0.0', false],
    ['100.63.255.255', false],
    ['100.64.0.0', true],
    ['100.127.255.255', true],
    ['100.128.0.0', false],
    ['126.255.255.255', false],
    ['127.0.0.0', true],
    ['127.255.255.255', true],
    ['128.0.0.0', false],
    ['169.253.255.255', false],
    ['169.254.0.0', true],
    ['169.254.255.255', true],
    ['169.255.0.0', false],
    ['172.15.255.255', false],
    ['172.16.0.0', true],
    ['172.31.255.255', true],
    ['172.32.0.0', false],
    ['192.0.0.0', true],
    ['192.0.1.0', false],
    ['192.167.255.255', false],
    ['192.168.0.0', true],
    ['192.168.255.255', true],
    ['192.169.0.0', false],
    ['198.17.255.255', false],
    ['198.18.0.0', true],
    ['198.19.255.255', true],
    ['198.20.0.0', false],
    ['223.255.255.255', false],
    ['224.0.0.0', true],
    ['239.255.255.255', true],
    ['240.0.0.0', true],
    ['255.255.255.255', true],
    ['8.8.8.8', false],
    ['::', true],
    ['::1', true],
    ['::7f00:1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['::ffff:10.1.2.3', true],
    ['::ffff:172.16.0.1', true],
    ['::ffff:8.8.8.8', false],
    ['fbff:ffff::', false],
    ['fc00::', true],
    ['fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['fe00::', false],
    ['fe7f:ffff::', false],
    ['fe80::', true],
    ['febf:ffff::', true],
    ['fec0::1', true],
    ['ff00::', true],
    ['ff02::1', true],
    ['fe80::1%en0', true],
    ['2606:4700::1111', false],
    // NAT64 (общий /96 и локальный /48): решает встроенный IPv4 — публичный проходит, частный и петля — нет.
    ['64:ff9b::808:808', false],
    ['64:ff9b::8.8.8.8', false],
    ['64:ff9b::7f00:1', true],
    ['64:ff9b::127.0.0.1', true],
    ['64:ff9b::a00:1', true],
    ['64:ff9b::c0a8:101', true],
    ['64:ff9b::a9fe:a9fe', true],
    ['64:ff9b::', true],
    ['64:ff9b::dfff:ffff', false],
    ['64:ff9b::e000:0', true],
    ['64:ff9b:1::808:808', false],
    ['64:ff9b:1:ffff:ffff:ffff:7f00:1', true],
    ['64:ff9b:1:ffff:ffff:ffff:808:808', false],
    ['64:ff9b:1::a00:1', true],
    ['64:ff9b:2::7f00:1', false],
    ['64:ff9a:ffff:ffff:ffff:ffff:7f00:1', false],
    // 6to4: IPv4 в битах 16–47.
    ['2002:808:808::', false],
    ['2002:808:808:ffff:ffff:ffff:ffff:ffff', false],
    ['2002:7f00:1::', true],
    ['2002:a00:1::1', true],
    ['2002:c0a8:101::', true],
    ['2002::', true],
    ['2003:7f00:1::', false],
    // Teredo — отказ целиком; соседние сети — нет.
    ['2001::', true],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', true],
    ['2001:0:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['2001:1::', false],
    ['2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false],
    ['2001:4860:4860::8888', false],
    ['not-an-ip', true],
    ['', true],
  ] as const)('%s → %s', (address, blocked) => {
    expect(isBlockedAddress(address)).toBe(blocked);
  });
});

describe('startOwnProxy: обычный HTTP, журнал, закрытие', () => {
  function plainGet(
    port: number,
    path: string,
  ): Promise<{ status: number; reason: string | undefined }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path,
        headers: { authorization: 'Bearer secret' },
      });
      req.once('response', (res) => {
        res.resume();
        resolve({
          status: res.statusCode ?? 0,
          reason: res.headers['x-parley-reason'] as string | undefined,
        });
      });
      req.once('error', reject);
      req.end();
    });
  }

  it('обычный HTTP через прокси — 403 plain-http; в журнале только источник, без пути, запроса и заголовков', async () => {
    const { port } = await start();
    expect(await plainGet(port, 'http://api.example.com/v1/x?token=secret-token')).toEqual({
      status: 403,
      reason: 'plain-http',
    });
    expect(await plainGet(port, '/relative')).toEqual({ status: 403, reason: 'plain-http' });
    const refusals = proxy!.refusals();
    expect(refusals.map((r) => [r.target, r.reason])).toEqual([
      ['http://api.example.com', 'plain-http'],
      ['(not an absolute URL)', 'plain-http'],
    ]);
    expect(JSON.stringify(refusals)).not.toMatch(/secret|token|Bearer/);
    expect(Number.isNaN(Date.parse(refusals[0]!.at))).toBe(false);
    expect(connects).toEqual([]);
  });

  it('журнал ограничен по длине и отдаёт копию', async () => {
    const { port } = await start();
    for (let i = 0; i <= OWN_PROXY_REFUSALS_LIMIT; i += 1)
      await expectRefused(port, `n${i}.example.org:443`, 'domain');
    const refusals = proxy!.refusals();
    expect(refusals).toHaveLength(OWN_PROXY_REFUSALS_LIMIT);
    expect(refusals[0]!.target).toBe('n1.example.org:443');
    expect(refusals.at(-1)!.target).toBe(`n${OWN_PROXY_REFUSALS_LIMIT}.example.org:443`);
    refusals.length = 0;
    expect(proxy!.refusals()).toHaveLength(OWN_PROXY_REFUSALS_LIMIT);
  });

  it('log получает строку на отказ и на туннель', async () => {
    const lines: string[] = [];
    const { port } = await start({ log: (line) => lines.push(line) });
    await expectRefused(port, 'evil.example.org:443', 'domain');
    const reply = await connectThrough(port, 'api.example.com:443');
    reply.socket.destroy();
    expect(lines).toEqual([
      'refused domain evil.example.org:443',
      `tunnel api.example.com:443 -> ${PUBLIC}:443`,
    ]);
  });

  it('слушает только 127.0.0.1', async () => {
    const { port } = await start();
    const reply = await connectThrough(port, 'evil.example.org:443');
    expect(reply.socket.remoteAddress).toBe('127.0.0.1');
    reply.socket.destroy();
  });

  it('close() рвёт открытые туннели, перестаёт принимать соединения; повторный close() безопасен', async () => {
    const upstreamSides: net.Socket[] = [];
    echo.on('connection', (socket) => upstreamSides.push(socket));
    const p = await start();
    const first = await connectThrough(p.port, 'api.example.com:443');
    const second = await connectThrough(p.port, 'api.example.com:443');
    expect([first.status, second.status]).toEqual([200, 200]);
    await p.close();
    await Promise.all([
      closedSocket(first.socket),
      closedSocket(second.socket),
      ...upstreamSides.map(closedSocket),
    ]);
    await p.close();
    await expect(connectThrough(p.port, 'api.example.com:443')).rejects.toThrow();
  });

  it('close() во время ожидания DNS не открывает туннель', async () => {
    let release: (value: { address: string; family: number }[]) => void = () => {};
    const slow: ProxyLookup = (hostname) => {
      lookups.push(hostname);
      return new Promise((resolve) => (release = resolve));
    };
    const p = await start({ lookup: slow });
    const pending = connectThrough(p.port, 'api.example.com:443');
    pending.catch(() => {});
    while (lookups.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await p.close();
    release([{ address: PUBLIC, family: 4 }]);
    await expect(pending).rejects.toThrow();
    expect(connects).toEqual([]);
  });
});
