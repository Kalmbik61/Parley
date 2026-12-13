import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

/**
 * CONNECT-прокси хоста для запуска общей песочницы `own` (Р6 спеки `docs/specs/2026-12-11-own-sandbox-design.md`,
 * задача 12.3 плана). Профиль песочницы пускает CLI наружу только на `localhost:<порт прокси>` и `localhost:<порт хоста>`;
 * всё, что уходит в интернет, идёт сюда и проходит, только если цель — домен из списка провайдера на порту 443 (или ровно
 * адрес и порт своего провайдера).
 *
 * Правила (решения ведущего по 12.3):
 * - только CONNECT; обычный HTTP через прокси (`GET http://…`) — 403;
 * - домен совпадает с записью списка точно, без учёта регистра и завершающей точки; поддомены неявно не разрешаются;
 * - IP-литерал в цели (v4, v6 в скобках, десятичная, шестнадцатеричная и прочие записи) — отказ, кроме ровно IP провайдера;
 * - имя разрешается один раз, соединение идёт на полученный адрес (против DNS rebinding); если хоть один адрес частный,
 *   петлевой, link-local, ULA, `0.0.0.0`, multicast, IPv4-mapped, NAT64 или 6to4 с таким IPv4 внутри или Teredo — отказ.
 * Журнал отказов хранит только цель и код причины: тела запросов и заголовки в него не попадают.
 */

export type OwnProxyRefusalReason =
  'domain' | 'port' | 'ip-literal' | 'private-address' | 'dns' | 'plain-http' | 'bad-target';

export interface OwnProxyRefusal {
  /** Время отказа, ISO 8601. */
  at: string;
  /** Цель CONNECT (`host:port`) или источник обычного HTTP-запроса (`http://host:port`), без пути и запроса. */
  target: string;
  reason: OwnProxyRefusalReason;
}

export interface ProxyLookupAddress {
  address: string;
  family: number;
}
/** Разрешение имени: все адреса сразу. Подменяется в тестах. */
export type ProxyLookup = (hostname: string) => Promise<ProxyLookupAddress[]>;
/** Соединение с апстримом по уже проверенному IP. Подменяется в тестах. */
export type ProxyConnect = (port: number, address: string) => net.Socket;

export interface OwnProxyOptions {
  /** Домены провайдера (API, вход); порт для них — 443. */
  domains: readonly string[];
  /** Разобранный адрес своего провайдера (`ANTHROPIC_BASE_URL` или аналог). */
  provider?: URL;
  /** Строка на каждый отказ и каждый открытый туннель. */
  log?: (line: string) => void;
  lookup?: ProxyLookup;
  connect?: ProxyConnect;
}

export interface OwnProxy {
  port: number;
  /** Последние отказы, старые первыми; не больше `OWN_PROXY_REFUSALS_LIMIT`. */
  refusals(): OwnProxyRefusal[];
  /** Закрывает сервер и все открытые туннели; повторный вызов безопасен. */
  close(): Promise<void>;
}

export class OwnProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OwnProxyConfigError';
  }
}

export const OWN_PROXY_REFUSALS_LIMIT = 500;
const TARGET_LIMIT = 256;
const HTTPS_PORT = 443;

export const defaultLookup: ProxyLookup = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true });
const defaultConnect: ProxyConnect = (port, address) => net.connect({ host: address, port });

// Адреса, куда прокси не ведёт по имени. IPv4-mapped (`::ffff:a.b.c.d`) BlockList сверяет с правилами IPv4 сам
// (проверено на Node 22; тест держит это поведение).
const BLOCKED = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], // «этот хост», в том числе 0.0.0.0
  ['10.0.0.0', 8], // частная сеть
  ['100.64.0.0', 10], // общая сеть провайдера (CGNAT)
  ['127.0.0.0', 8], // петля
  ['169.254.0.0', 16], // link-local
  ['172.16.0.0', 12], // частная сеть
  ['192.0.0.0', 24], // служебные назначения IETF
  ['192.168.0.0', 16], // частная сеть
  ['198.18.0.0', 15], // стенды
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // зарезервировано, в том числе 255.255.255.255
] as const) {
  BLOCKED.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 96], // `::`, `::1` и устаревшие IPv4-compatible
  ['fc00::', 7], // ULA
  ['fe80::', 10], // link-local
  ['fec0::', 10], // устаревшие site-local
  ['ff00::', 8], // multicast
] as const) {
  BLOCKED.addSubnet(address, prefix, 'ipv6');
}

// IPv6 со встроенным IPv4: через NAT64 и 6to4 такой адрес ведёт на этот IPv4, поэтому решает правило IPv4. Teredo
// (`2001::/32`) — отказ целиком: адрес клиента в нём скрыт инверсией, адрес сервера — чужой ретранслятор.
const NAT64 = new net.BlockList();
NAT64.addSubnet('64:ff9b::', 96, 'ipv6'); // общий префикс NAT64 (RFC 6052): IPv4 — последние 32 бита
NAT64.addSubnet('64:ff9b:1::', 48, 'ipv6'); // локальный префикс NAT64 (RFC 8215): IPv4 — последние 32 бита (раскладка /96)
const SIX_TO_FOUR = new net.BlockList();
SIX_TO_FOUR.addSubnet('2002::', 16, 'ipv6'); // 6to4 (RFC 3056): IPv4 — биты 16–47
const TEREDO = new net.BlockList();
TEREDO.addSubnet('2001::', 32, 'ipv6');

/** 16 байт IPv6-адреса без зоны (в том числе с IPv4 в конце: `::ffff:1.2.3.4`). */
function ipv6Bytes(address: string): number[] {
  let text = address;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted !== null) {
    const [a, b, c, d] = dotted[1]!.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') as [string, string] : [text, undefined];
  const words = (part: string | undefined) => (part ? part.split(':').map(word => parseInt(word, 16)) : []);
  const left = words(head);
  const right = words(tail);
  const all = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  return all.flatMap(word => [word >> 8, word & 0xff]);
}
const ipv4At = (bytes: number[], offset: number): string => bytes.slice(offset, offset + 4).join('.');

/** Адрес, на который прокси не соединяет по имени. Не-IP и адрес с зоной (`fe80::1%en0`) — тоже «нельзя». */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return BLOCKED.check(address, 'ipv4');
  if (family !== 6) return true;
  if (address.includes('%') || BLOCKED.check(address, 'ipv6') || TEREDO.check(address, 'ipv6')) return true;
  if (NAT64.check(address, 'ipv6')) return BLOCKED.check(ipv4At(ipv6Bytes(address), 12), 'ipv4');
  if (SIX_TO_FOUR.check(address, 'ipv6')) return BLOCKED.check(ipv4At(ipv6Bytes(address), 2), 'ipv4');
  return false;
}

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
/** Имя в нижнем регистре без завершающей точки или `null`, если это не имя узла. */
function normalizeName(raw: string): string | null {
  const name = raw.toLowerCase().replace(/\.$/, '');
  if (name.length === 0 || name.length > 253) return null;
  return name.split('.').every((label) => LABEL.test(label)) ? name : null;
}
/**
 * Имя, которое парсер URL (WHATWG) и `inet_aton` прочли бы как IPv4: последняя метка — число (`2130706433`, `127.1`,
 * `0x7f.1`, `0177.0.0.1`). Домена верхнего уровня из цифр не бывает.
 */
function endsInNumber(name: string): boolean {
  const last = name.split('.').at(-1) ?? '';
  return /^(?:0x[0-9a-f]*|[0-9]+)$/.test(last);
}
/** Каноническая запись IPv6 без скобок (`2001:0DB8::1` → `2001:db8::1`) или `null`. Адрес с зоной не принимается. */
function canonicalIpv6(raw: string): string | null {
  if (!net.isIPv6(raw) || raw.includes('%')) return null;
  return new URL(`http://[${raw}]/`).hostname.slice(1, -1);
}

type ProviderRule =
  { kind: 'name'; host: string; port: number } | { kind: 'ip'; host: string; port: number };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Правило для своего адреса провайдера. `localhost`, `127.0.0.1`, `::1` прокси не обслуживает: CLI ходит туда мимо
 * прокси по `NO_PROXY`, порт открывает профиль (12.1). Открытый HTTP не на локальном адресе — ошибка: CONNECT для него не
 * годится.
 */
function providerRule(url: URL): ProviderRule | null {
  const host = url.hostname.toLowerCase();
  const local = LOCAL_HOSTS.has(host);
  if (url.protocol === 'http:') {
    if (local) return null;
    throw new OwnProxyConfigError(
      `Provider address ${url.origin} uses plain http outside localhost; the sandbox proxy only tunnels https (CONNECT)`,
    );
  }
  if (url.protocol !== 'https:') {
    throw new OwnProxyConfigError(
      `Provider address scheme ${url.protocol} is not supported by the sandbox proxy`,
    );
  }
  if (local) return null;
  const port = url.port === '' ? HTTPS_PORT : Number(url.port);
  if (host.startsWith('[')) {
    const ip = canonicalIpv6(host.slice(1, -1));
    if (ip === null)
      throw new OwnProxyConfigError(`Provider address ${url.origin} has an unsupported IPv6 host`);
    return { kind: 'ip', host: ip, port };
  }
  if (net.isIPv4(host)) return { kind: 'ip', host, port };
  const name = normalizeName(host);
  if (name === null || endsInNumber(name)) {
    throw new OwnProxyConfigError(`Provider address ${url.origin} has an unsupported host`);
  }
  return { kind: 'name', host: name, port };
}

type Verdict =
  | { ok: false; reason: OwnProxyRefusalReason }
  | { ok: true; name: string; port: number }
  | { ok: true; address: string; port: number };

/** Разбор цели CONNECT без обращения к DNS. */
function checkTarget(
  target: string,
  names: ReadonlyMap<string, ReadonlySet<number>>,
  providerIp: { host: string; port: number } | null,
): Verdict {
  const m = /^(\[[^[\]]*\]|[^:[\]]+):([1-9][0-9]{0,4})$/.exec(target);
  if (m === null || target.length > TARGET_LIMIT) return { ok: false, reason: 'bad-target' };
  const [, rawHost = '', rawPort = ''] = m;
  const port = Number(rawPort);
  if (port > 65535) return { ok: false, reason: 'bad-target' };

  // IP-литерал проходит, только если это ровно адрес провайдера в канонической записи; иначе — отказ.
  const literal = rawHost.startsWith('[')
    ? (canonicalIpv6(rawHost.slice(1, -1)) ?? '')
    : net.isIPv4(rawHost)
      ? rawHost
      : null;
  if (literal !== null) {
    if (providerIp === null || literal !== providerIp.host)
      return { ok: false, reason: 'ip-literal' };
    if (port !== providerIp.port) return { ok: false, reason: 'port' };
    return { ok: true, address: literal, port };
  }

  const name = normalizeName(rawHost);
  if (name === null) return { ok: false, reason: 'bad-target' };
  if (endsInNumber(name)) return { ok: false, reason: 'ip-literal' };
  const ports = names.get(name);
  if (ports === undefined) return { ok: false, reason: 'domain' };
  if (!ports.has(port)) return { ok: false, reason: 'port' };
  return { ok: true, name, port };
}

/** Источник обычного HTTP-запроса без пути и строки запроса: в ней могут быть токены. */
function plainTarget(url: string | undefined): string {
  try {
    const parsed = new URL(url ?? '');
    return `${parsed.protocol}//${parsed.host}`.slice(0, TARGET_LIMIT);
  } catch {
    return '(not an absolute URL)';
  }
}

export async function startOwnProxy(options: OwnProxyOptions): Promise<OwnProxy> {
  const lookup = options.lookup ?? defaultLookup;
  const connect = options.connect ?? defaultConnect;
  const log = options.log ?? (() => {});

  const names = new Map<string, Set<number>>();
  const allowName = (name: string, port: number) => {
    const ports = names.get(name) ?? new Set<number>();
    ports.add(port);
    names.set(name, ports);
  };
  for (const raw of options.domains) {
    const name = normalizeName(raw);
    if (name === null || endsInNumber(name)) {
      throw new OwnProxyConfigError(
        `Sandbox proxy domain ${JSON.stringify(raw)} is not a host name`,
      );
    }
    allowName(name, HTTPS_PORT);
  }
  let providerIp: { host: string; port: number } | null = null;
  const provider = options.provider === undefined ? null : providerRule(options.provider);
  if (provider?.kind === 'name') allowName(provider.host, provider.port);
  if (provider?.kind === 'ip') providerIp = { host: provider.host, port: provider.port };

  const journal: OwnProxyRefusal[] = [];
  const record = (target: string, reason: OwnProxyRefusalReason) => {
    journal.push({ at: new Date().toISOString(), target: target.slice(0, TARGET_LIMIT), reason });
    if (journal.length > OWN_PROXY_REFUSALS_LIMIT)
      journal.splice(0, journal.length - OWN_PROXY_REFUSALS_LIMIT);
    log(`refused ${reason} ${target.slice(0, TARGET_LIMIT)}`);
  };

  // Сокеты туннелей и ждущих CONNECT: после ответа на CONNECT сервер HTTP их больше не отслеживает.
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  let closed = false;

  const refuseConnect = (client: Duplex, target: string, reason: OwnProxyRefusalReason) => {
    record(target, reason);
    client.end(
      `HTTP/1.1 403 Forbidden\r\nX-Parley-Reason: ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    );
  };

  const tunnel = (client: Duplex, head: Buffer, label: string, address: string, port: number) => {
    const upstream = connect(port, address);
    track(upstream);
    let established = false;
    upstream.once('connect', () => {
      if (closed || client.destroyed) {
        upstream.destroy();
        return;
      }
      established = true;
      log(`tunnel ${label} -> ${address}:${port}`);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', (error) => {
      log(`upstream error ${label}: ${error.message}`);
      if (!established && !client.destroyed) {
        client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      } else {
        client.destroy();
      }
    });
    upstream.on('close', () => {
      if (established) client.destroy();
    });
    client.on('close', () => upstream.destroy());
  };

  const onConnect = async (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    client.on('error', () => client.destroy());
    const target = req.url ?? '';
    const verdict = checkTarget(target, names, providerIp);
    if (!verdict.ok) return refuseConnect(client, target, verdict.reason);
    if ('address' in verdict) return tunnel(client, head, target, verdict.address, verdict.port);

    // Имя разрешается один раз: проверяется и используется один и тот же ответ.
    let addresses: ProxyLookupAddress[];
    try {
      addresses = await lookup(verdict.name);
    } catch {
      addresses = [];
    }
    if (closed || client.destroyed) return;
    if (addresses.length === 0 || addresses.some((a) => net.isIP(a.address) === 0)) {
      return refuseConnect(client, target, 'dns');
    }
    if (addresses.some((a) => isBlockedAddress(a.address)))
      return refuseConnect(client, target, 'private-address');
    tunnel(client, head, target, addresses[0]!.address, verdict.port);
  };

  const server = http.createServer((req, res) => {
    record(plainTarget(req.url), 'plain-http');
    res.writeHead(403, {
      'content-type': 'text/plain',
      'x-parley-reason': 'plain-http',
      connection: 'close',
    });
    res.end('parley proxy: CONNECT only\n');
  });
  server.on('connect', (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    void onConnect(req, client, head);
  });
  // Запрос с `Upgrade` минует обработчик запросов: отказ тот же, что у обычного HTTP.
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex) => {
    record(plainTarget(req.url), 'plain-http');
    socket.end(
      'HTTP/1.1 403 Forbidden\r\nX-Parley-Reason: plain-http\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Sandbox proxy has no TCP address');

  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    refusals: () => journal.map((entry) => ({ ...entry })),
    close: () => {
      closing ??= new Promise<void>((resolve) => {
        closed = true;
        server.close(() => resolve());
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    },
  };
}
