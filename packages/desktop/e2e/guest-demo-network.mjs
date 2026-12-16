import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { URL } from 'node:url';
import path from 'node:path';

export const CABINET_ORIGIN = 'https://shop.example.test';
const COOKIE = 'guest_demo_login=synthetic-only';
const CABINET_HTML = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Кабинет · учебный сайт</title><style>
body{font:18px system-ui;max-width:760px;margin:48px auto;padding:24px;background:#f4f6fb;color:#172033}section{background:white;padding:28px;border-radius:16px;margin:24px 0}label{display:block;margin:16px 0}input,button{font:inherit;padding:12px;border:1px solid #91a1bd;border-radius:8px}button{background:#234ad8;color:white;cursor:pointer}small{display:block;margin:12px 0;color:#53627b}[hidden]{display:none!important}#result{color:#a01832}</style>
<h1>Кабинет</h1><p>Учебный сайт. Все данные синтетические; настоящие учётные данные вводить не нужно.</p>
<section id="login"><h2>Тестовый вход</h2><form id="login-form"><label>Имя <input name="user" value="demo" required autocomplete="off"></label><label>Пароль <input name="password" type="password" value="demo" required autocomplete="off"></label><small>Тестовая пара: demo / demo</small><button>Войти</button></form><p id="login-error" role="alert"></p></section>
<section id="profile" hidden><h2>Профиль покупателя</h2><label>Имя <input id="display-name" value="Тестовый покупатель"></label><label>Способ получения <select id="delivery"><option>Самовывоз</option><option>Доставка</option></select></label><p id="safe-label">Безопасная метка: demo-safe-label</p><button id="save" data-demo-marker="DEMO-SAVE-500">Сохранить</button><p id="result" role="status"></p></section>
<script>
document.querySelector('#login-form').onsubmit=async(event)=>{event.preventDefault();const form=new FormData(event.target);if(form.get('user')!=='demo'||form.get('password')!=='demo'){document.querySelector('#login-error').textContent='Используйте тестовую пару demo / demo';return;}const response=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:'demo',password:'demo'})});if(response.ok){document.querySelector('#login').hidden=true;document.querySelector('#profile').hidden=false;}};
document.querySelector('#save').onclick=async()=>{const response=await fetch('/api/profile',{method:'POST',headers:{'Content-Type':'application/json','X-Demo-Label':'demo-safe-label','Authorization':'Bearer synthetic-demo-token'},body:JSON.stringify({name:document.querySelector('#display-name').value,delivery:document.querySelector('#delivery').value,marker:'DEMO-SAVE-500'})});const data=await response.json();document.querySelector('#result').textContent='Ошибка сохранения: '+data.marker+' · '+data.label;console.error('DEMO-SAVE-500: ошибка POST /api/profile · demo-safe-label');};
</script></html>`;

/** Only this origin is synthetic; an undefined result must use the ordinary network path. */
export function cabinetResponse(url, method, cookie = '') {
  const target = new URL(url);
  if (target.origin !== CABINET_ORIGIN) return undefined;
  const headers = { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' };
  if (method === 'GET' && target.pathname === '/') return { status: 200, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' }, body: CABINET_HTML };
  if (method === 'POST' && target.pathname === '/api/login') return { status: 200, headers: { ...headers, 'set-cookie': `${COOKIE}; Path=/; Secure; HttpOnly; SameSite=Strict` }, body: '{"ok":true}' };
  if (method === 'POST' && target.pathname === '/api/profile') {
    return cookie.split(';').some((value) => value.trim() === COOKIE)
      ? { status: 500, headers, body: '{"error":"synthetic_save_failure","marker":"DEMO-SAVE-500","label":"demo-safe-label"}' }
      : { status: 401, headers, body: '{"error":"test_login_required"}' };
  }
  return { status: 404, headers, body: '{"error":"not_found"}' };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(server.address().port); });
  });
}

/** Per-run CA and SPKI; never install a certificate or modify the human's browser profile. */
export async function createGuestDemoNetwork() {
  const directory = await mkdtemp(path.join(tmpdir(), 'parley-guest-demo-tls-'));
  const servers = [];
  const sockets = new Set();
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    await rm(directory, { recursive: true, force: true });
  };
  const track = (server) => {
    servers.push(server);
    server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    return server;
  };
  try {
    const caFile = path.join(directory, 'ca.pem');
    const openssl = (...args) => execFileSync('openssl', args, { cwd: directory, stdio: 'pipe' });
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Parley synthetic demo CA');
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=127.0.0.1');
    await writeFile(path.join(directory, 'leaf.ext'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    openssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '1', '-extfile', 'leaf.ext');
    const cert = await readFile(path.join(directory, 'leaf.pem'));
    const key = await readFile(path.join(directory, 'leaf.key'));
    const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
    const welcome = await readFile(new URL('./guest-demo-welcome.html', import.meta.url), 'utf8');
    let targetPort;
    const server = track(createServer({ cert, key }, (req, res) => {
      if (req.url === '/demo' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, {
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        });
        res.end(req.method === 'HEAD' ? undefined : welcome.replaceAll('__WEB_ORIGIN__', webOrigin));
        return;
      }
      if (!targetPort) { res.writeHead(503).end(); return; }
      const upstream = request({ hostname: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers }, (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
        reply.on('error', () => res.destroy());
      });
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.on('aborted', () => upstream.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    }));
    server.on('upgrade', (req, client, head) => {
      if (!targetPort) { client.destroy(); return; }
      const upstream = connect(targetPort, '127.0.0.1', () => {
        const headers = req.rawHeaders.map((value, i) => value + (i % 2 ? '\r\n' : ': ')).join('');
        upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${headers}\r\n`);
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      upstream.once('close', () => { sockets.delete(upstream); client.destroy(); });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      client.once('close', () => upstream.destroy());
    });
    const webOrigin = `https://127.0.0.1:${await listen(server)}`;
    return {
      webOrigin, caFile, spki,
      frontRelay: async (port) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback Relay port');
        targetPort = port;
        return { relay: webOrigin.replace('https:', 'wss:'), caFile };
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}
