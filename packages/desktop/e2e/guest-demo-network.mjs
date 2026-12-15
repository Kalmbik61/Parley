import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { URL } from 'node:url';
import path from 'node:path';
import { createServer as createTlsServer } from 'node:tls';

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
export async function createGuestDemoNetwork({ guestDist }) {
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
    const root = await realpath(guestDist);
    await stat(path.join(root, 'index.html'));
    const welcome = await readFile(new URL('./guest-demo-welcome.html', import.meta.url), 'utf8');
    let relayOrigin;
    const server = track(createServer({ cert, key }, async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      try {
        const pathname = decodeURIComponent(new URL(req.url, 'https://127.0.0.1').pathname);
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
        if (pathname === '/demo') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
          res.end(welcome.replaceAll('__WEB_ORIGIN__', webOrigin));
          return;
        }
        const file = await realpath(path.resolve(root, pathname.slice(1) || 'index.html'));
        if (!file.startsWith(root + path.sep) || !(await stat(file)).isFile()) { res.writeHead(404).end(); return; }
        const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ttf': 'font/ttf' };
        res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream');
        if (path.extname(file) === '.html') res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ${relayOrigin ?? ''}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
        res.end(req.method === 'HEAD' ? undefined : await readFile(file));
      } catch { res.writeHead(404).end(); }
    }));
    const webOrigin = `https://127.0.0.1:${await listen(server)}`;
    return {
      webOrigin, caFile, spki,
      frontRelay: async (targetPort) => {
        if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('Invalid loopback Relay port');
        const tls = track(createTlsServer({ key, cert }, (client) => {
          const upstream = connect(targetPort, '127.0.0.1');
          sockets.add(upstream);
          upstream.once('close', () => { sockets.delete(upstream); client.destroy(); });
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          client.once('close', () => upstream.destroy());
          client.pipe(upstream).pipe(client);
        }));
        relayOrigin = `wss://127.0.0.1:${await listen(tls)}`;
        return { relay: relayOrigin, caFile };
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}
