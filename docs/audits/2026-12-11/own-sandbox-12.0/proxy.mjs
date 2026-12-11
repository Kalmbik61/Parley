#!/usr/bin/env node
// Прототип прокси хоста для own (12.0): только CONNECT, только домены из списка, порт 443, без IP-литералов;
// адрес, в который разрешилось имя, не должен быть локальным или частным. node proxy.mjs <portfile> <domain>...
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { writeFileSync } from 'node:fs';
const [portFile, ...allow] = process.argv.slice(2);
const log = (...a) => console.error('[proxy]', ...a);
const privateIp = (ip) => net.isIPv6(ip)
  ? /^(::1$|fe80:|fc|fd|::ffff:(127\.|10\.|192\.168\.|169\.254\.))/i.test(ip)
  : /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const server = http.createServer((req, res) => { // обычный HTTP через прокси (GET http://…) не обслуживается
  log('DENY plain', req.method, req.url); res.writeHead(403, { 'content-type': 'text/plain' }); res.end('parley proxy: CONNECT only\n');
});
server.on('connect', async (req, socket) => {
  const refuse = (why) => { log('DENY', req.url, why); socket.end(`HTTP/1.1 403 Forbidden\r\nX-Parley-Reason: ${why}\r\n\r\n`); };
  const m = /^([^:]+|\[[^\]]+\]):(\d+)$/.exec(req.url ?? '');
  if (!m) return refuse('bad-target');
  const host = m[1].replace(/^\[|\]$/g, '').toLowerCase(); const port = Number(m[2]);
  if (net.isIP(host)) return refuse('ip-literal');
  if (port !== 443) return refuse('port');
  if (!allow.includes(host)) return refuse('domain');
  let address;
  try { ({ address } = await dns.lookup(host)); } catch { return refuse('dns'); }
  if (privateIp(address)) return refuse('private-address');
  const up = net.connect(port, address, () => { log('ALLOW', host, address); socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(socket); socket.pipe(up); });
  up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
});
server.listen(0, '127.0.0.1', () => { writeFileSync(portFile, String(server.address().port)); log('listening', server.address().port, 'allow', allow.join(',')); });
