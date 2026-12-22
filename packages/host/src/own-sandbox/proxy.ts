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

export interface GuestProxyAccess {
  /** Явно разрешённые DNS-имена (включая `localhost`) → порты. */
  names: ReadonlyMap<string, ReadonlySet<number>>;
  /** Канонические IP-литералы (`127.0.0.1`, `::1`, частный IPv4 владельца) → порты. */
  literals: ReadonlyMap<string, ReadonlySet<number>>;
  /** Произвольные публичные сайты на обычных портах 80 и 443; DNS проверяется при соединении. */
  anyPublic: boolean;
}

export interface OwnProxyOptions {
  /** Домены провайдера (API, вход); порт для них — 443. */
  domains: readonly string[];
  /** Разобранный адрес своего провайдера (`ANTHROPIC_BASE_URL` или аналог). */
  provider?: URL;
  /**
   * Гостевой браузер: точные адреса из политики допуска и опционально любые публичные сайты.
   * Без этого поля поведение прежнее — только CONNECT к доменам провайдера, открытый HTTP запрещён.
   */
  guest?: GuestProxyAccess;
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
  | { ok: true; name: string; port: number; local?: boolean }
  | { ok: true; address: string; port: number };

interface GuestRules {
  names: Map<string, Set<number>>;
  literals: Map<string, Set<number>>;
  anyPublic: boolean;
}

/** Нормализация гостевых правил: канонические имена и IP, порты 1..65535. */
function guestRules(access: GuestProxyAccess): GuestRules {
  const names = new Map<string, Set<number>>();
  for (const [raw, ports] of access.names) {
    const name = normalizeName(raw);
    if (name === null) throw new OwnProxyConfigError(`Guest proxy name ${JSON.stringify(raw)} is not a host name`);
    const set = names.get(name) ?? new Set<number>();
    for (const port of ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OwnProxyConfigError(`Guest proxy port ${port} for ${name} is out of range`);
      set.add(port);
    }
    names.set(name, set);
  }
  const literals = new Map<string, Set<number>>();
  for (const [raw, ports] of access.literals) {
    const address = net.isIPv4(raw)
      ? raw
      : canonicalIpv6(raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw);
    if (address === null) throw new OwnProxyConfigError(`Guest proxy literal ${JSON.stringify(raw)} is not a canonical IP address`);
    const set = literals.get(address) ?? new Set<number>();
    for (const port of ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OwnProxyConfigError(`Guest proxy port ${port} for ${address} is out of range`);
      set.add(port);
    }
    literals.set(address, set);
  }
  return { names, literals, anyPublic: access.anyPublic };
}

/** Разбор цели CONNECT без обращения к DNS. */
function checkTarget(
  target: string,
  names: ReadonlyMap<string, ReadonlySet<number>>,
  providerIp: { host: string; port: number } | null,
  guest: GuestRules | null,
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
  if (guest !== null) {
    // Гостевой браузер: точные литералы из политики; имена из политики; публичный режим — только 80/443.
    if (literal !== null) {
      if (literal === '') return { ok: false, reason: 'bad-target' };
      if (guest.literals.get(literal)?.has(port)) return { ok: true, address: literal, port };
      return { ok: false, reason: 'ip-literal' };
    }
    const name = normalizeName(rawHost);
    if (name === null) return { ok: false, reason: 'bad-target' };
    if (endsInNumber(name)) return { ok: false, reason: 'ip-literal' };
    if (guest.names.get(name)?.has(port)) return { ok: true, name, port, local: name === 'localhost' };
    if (guest.anyPublic && (port === 443 || port === 80)) return { ok: true, name, port };
    return { ok: false, reason: 'domain' };
  }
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
  const guest = options.guest === undefined ? null : guestRules(options.guest);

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

  // Единый подъём апстрима: адреса пробуются по порядку (localhost может слушать только один из семейств).
  const openUpstream = (addresses: readonly string[], port: number): Promise<{ socket: net.Socket; address: string }> =>
    new Promise((resolve, reject) => {
      let index = 0;
      const attempt = (): void => {
        if (closed) { reject(new Error('proxy closed')); return; }
        const address = addresses[index];
        if (address === undefined) { reject(new Error('no reachable address')); return; }
        index += 1;
        const upstream = connect(port, address);
        track(upstream);
        // Слушатель ошибки снимается с решённого сокета: поздняя ошибка туннеля не должна открывать новую попытку.
        const onError = (): void => { upstream.destroy(); attempt(); };
        upstream.once('connect', () => { upstream.removeListener('error', onError); resolve({ socket: upstream, address }); });
        upstream.once('error', onError);
      };
      attempt();
    });

  const tunnel = (client: Duplex, head: Buffer, label: string, addresses: readonly string[], port: number) => {
    let upstream: net.Socket | undefined;
    openUpstream(addresses, port).then(({ socket, address }) => {
      upstream = socket;
      if (closed || client.destroyed) { upstream.destroy(); return; }
      log(`tunnel ${label} -> ${address}:${port}`);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
      // openUpstream отдаёт только соединённый сокет: ошибки до установки он перебирает сам.
      upstream.once('close', () => client.destroy());
      upstream.on('error', () => client.destroy());
    }).catch(() => {
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    client.on('close', () => upstream?.destroy());
  };

  const LOOPBACK = new Set(['127.0.0.1', '::1']);
  /** Итог проверки разрешения имени: `local` снимает запрет частных адресов только для `localhost`. */
  const dnsRefusal = (addresses: ProxyLookupAddress[], local: boolean): OwnProxyRefusalReason | null => {
    if (addresses.length === 0 || addresses.some((a) => net.isIP(a.address) === 0)) return 'dns';
    if (local) return addresses.every((a) => LOOPBACK.has(a.address)) ? null : 'private-address';
    if (addresses.some((a) => isBlockedAddress(a.address))) return 'private-address';
    return null;
  };

  /** Проверка цели открытого HTTP/WS (`http://host:port/path`) для гостевого режима. Переиспользует checkTarget. */
  const guestPlainVerdict = async (url: string): Promise<
    | { ok: false; reason: OwnProxyRefusalReason }
    | { ok: true; addresses: readonly string[]; port: number; label: string }
  > => {
    let target: URL;
    try { target = new URL(url); } catch { return { ok: false, reason: 'bad-target' }; }
    if (target.protocol !== 'http:' || target.username !== '' || target.password !== '') return { ok: false, reason: 'plain-http' };
    const port = target.port === '' ? 80 : Number(target.port);
    if (!Number.isInteger(port) || port < 1) return { ok: false, reason: 'bad-target' };
    const verdict = checkTarget(`${target.hostname}:${port}`, names, providerIp, guest);
    if (!verdict.ok) return verdict;
    if ('address' in verdict) return { ok: true, addresses: [verdict.address], port, label: `${target.hostname}:${port}` };
    // Имя разрешается один раз: проверяется и используется один и тот же ответ.
    let addresses: ProxyLookupAddress[];
    try { addresses = await lookup(verdict.name); } catch { addresses = []; }
    if (closed) return { ok: false, reason: 'dns' };
    const refusal = dnsRefusal(addresses, verdict.local === true);
    if (refusal) return { ok: false, reason: refusal };
    return { ok: true, addresses: addresses.map((entry) => entry.address), port, label: `${verdict.name}:${port}` };
  };

  const onConnect = async (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    client.on('error', () => client.destroy());
    const target = req.url ?? '';
    const verdict = checkTarget(target, names, providerIp, guest);
    if (!verdict.ok) return refuseConnect(client, target, verdict.reason);
    if ('address' in verdict) return tunnel(client, head, target, [verdict.address], verdict.port);

    // Имя разрешается один раз: проверяется и используется один и тот же ответ.
    let addresses: ProxyLookupAddress[];
    try {
      addresses = await lookup(verdict.name);
    } catch {
      addresses = [];
    }
    if (closed || client.destroyed) return;
    const refusal = dnsRefusal(addresses, verdict.local === true);
    if (refusal) return refuseConnect(client, target, refusal);
    tunnel(client, head, target, addresses.map((entry) => entry.address), verdict.port);
  };

  const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
  const forwardPlain = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const verdict = await guestPlainVerdict(req.url ?? '');
    if (!verdict.ok || closed) {
      record(plainTarget(req.url), verdict.ok ? 'dns' : verdict.reason);
      res.writeHead(403, { 'content-type': 'text/plain', 'x-parley-reason': verdict.ok ? 'dns' : verdict.reason, connection: 'close' });
      res.end('parley proxy: refused\n');
      return;
    }
    const target = new URL(req.url!);
    const headers: Record<string, unknown> = { ...req.headers };
    for (const key of Object.keys(headers)) if (HOP_BY_HOP.has(key.toLowerCase())) delete headers[key];
    // Host только из проверенного target: сырое значение клиента не пересылается.
    headers['host'] = target.host;
    headers['connection'] = 'close';
    let upstream: net.Socket;
    try { upstream = (await openUpstream(verdict.addresses, verdict.port)).socket; }
    catch {
      record(plainTarget(req.url), 'dns');
      if (!res.headersSent) res.writeHead(502, { connection: 'close' });
      res.end();
      return;
    }
    if (closed) {
      upstream.destroy();
      if (!res.headersSent) res.writeHead(502, { connection: 'close' });
      res.end();
      return;
    }
    const upstreamRequest = http.request(
      {
        host: verdict.addresses[0], port: verdict.port, method: req.method, path: target.pathname + target.search,
        headers: headers as Record<string, string>, createConnection: () => upstream,
      },
      (upstreamResponse) => {
        const responseHeaders: Record<string, unknown> = { ...upstreamResponse.headers };
        for (const key of Object.keys(responseHeaders)) if (HOP_BY_HOP.has(key.toLowerCase())) delete responseHeaders[key];
        res.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders as Record<string, string>);
        upstreamResponse.pipe(res);
      },
    );
    upstreamRequest.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { connection: 'close' });
      res.end();
    });
    req.pipe(upstreamRequest);
  };

  const forwardUpgrade = async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const verdict = await guestPlainVerdict(req.url ?? '');
    if (!verdict.ok || closed) {
      record(plainTarget(req.url), verdict.ok ? 'dns' : verdict.reason);
      socket.end('HTTP/1.1 403 Forbidden\r\nX-Parley-Reason: refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const target = new URL(req.url!);
    const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index]!;
      const value = req.rawHeaders[index + 1]!;
      const lower = name.toLowerCase();
      if (lower === 'proxy-authorization' || lower === 'proxy-connection' || lower === 'host') continue;
      lines.push(`${name}: ${value}`);
    }
    lines.push(`Host: ${target.host}`);
    const requestHead = Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), head]);
    let upstream: net.Socket;
    let upstreamAddress = verdict.addresses[0]!;
    try {
      const opened = await openUpstream(verdict.addresses, verdict.port);
      upstream = opened.socket;
      upstreamAddress = opened.address;
    } catch {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    if (closed || socket.destroyed) { upstream.destroy(); socket.destroy(); return; }
    log(`tunnel ${verdict.label} -> ${upstreamAddress}:${verdict.port}`);
    upstream.write(requestHead);
    upstream.pipe(socket);
    socket.pipe(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  };

  const server = http.createServer((req, res) => {
    if (guest !== null) return void forwardPlain(req, res);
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
  // Запрос с `Upgrade` минует обработчик запросов: для гостя форвардим ws:// к разрешённым адресам.
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    // После апгрейда сервер сокет больше не отслеживает: без учёта close() ждал бы, пока его закроет клиент.
    track(socket);
    socket.on('error', () => socket.destroy());
    if (guest !== null) return void forwardUpgrade(req, socket, head);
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
