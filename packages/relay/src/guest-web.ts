import { lstatSync, readFileSync } from 'node:fs';
import type http from 'node:http';
import { join } from 'node:path';

const types: Readonly<Record<string, string>> = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  ttf: 'font/ttf',
  woff2: 'font/woff2',
  png: 'image/png',
  svg: 'image/svg+xml',
};

/** Проверяет и фиксирует одну сборку до того, как hosted Relay объявит клиент доступным. */
export function createGuestWeb(root: string, origin: string): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
  let websocketOrigin: string;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password
      || !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(url.hostname)) throw new Error();
    websocketOrigin = `wss://${url.host}`;
  } catch {
    throw new Error('Invalid guest web origin');
  }

  const files = new Map<string, { body: Buffer; type: string }>();
  let entry: string;
  try {
    if (!lstatSync(join(root, 'assets')).isDirectory()) throw new Error();
    const read = (name: string): Buffer => {
      const file = join(root, name);
      if (!lstatSync(file).isFile()) throw new Error();
      const body = readFileSync(file);
      if (!body.length) throw new Error();
      return body;
    };
    const index = read('index.html');
    const html = index.toString('utf8');
    if (!/<!doctype html>/i.test(html) || !/<div\s+id=["']root["']\s*>/i.test(html)) throw new Error();

    const pending: string[] = [];
    for (const match of html.matchAll(/(?:^|\s)(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      pending.push(match[1] ?? match[2] ?? match[3]!);
    }
    if (!pending.some((name) => name.endsWith('.js')) || !pending.some((name) => name.endsWith('.css'))) throw new Error();
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
    if (!scripts.length) throw new Error();
    let moduleEntry: string | undefined;
    for (const script of scripts) {
      const match = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/.exec(script[1]!);
      if (!/(?:^|\s)type=["']module["']/i.test(script[1]!) || match === null || script[2]!.trim()) throw new Error();
      moduleEntry ??= match[1] ?? match[2] ?? match[3]!;
    }
    if (moduleEntry === undefined) throw new Error();
    entry = moduleEntry;
    files.set('/', { body: index, type: 'text/html; charset=utf-8' });

    // Только ссылки текущего index и его JS/CSS, а не оставшиеся файлы других сборок.
    for (let i = 0; i < pending.length; i++) {
      const name = pending[i]!;
      if (files.has(name)) continue;
      const match = /^\/assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,}\.([a-z0-9]+)$/.exec(name);
      const type = match && Object.hasOwn(types, match[1]!) && types[match[1]!];
      if (!type) throw new Error();
      const body = read(name);
      files.set(name, { body, type });
      const text = body.toString('utf8');
      if (name.endsWith('.js')) {
        // shortcut: плоские assets Vite; при смене формата сборки нужен явный manifest.
        for (const ref of text.matchAll(/["']((?:\/assets\/|assets\/|\.\/|\.\.\/)[^"'\s]+)["']/g)) {
          const value = ref[1]!;
          pending.push(value.startsWith('./') ? `/assets/${value.slice(2)}` : value.startsWith('assets/') ? `/${value}` : value);
        }
      } else if (name.endsWith('.css')) {
        for (const ref of text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]*))\s*\)|@import\s+["']([^"']+)["']/g)) {
          const value = ref[1] ?? ref[2] ?? ref[3] ?? ref[4]!;
          pending.push(value.startsWith('/') ? value : `/assets/${value.replace(/^\.\//, '')}`);
        }
      }
    }
    if (files.get(entry)?.type !== types.js) throw new Error();
  } catch {
    // Не включаем пути, URL и параметры приглашения в ошибки или журналы.
    throw new Error('Invalid guest web bundle');
  }

  const policy = `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ${websocketOrigin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    // Без URL-нормализации: encoded slash, traversal и absolute-form не становятся маршрутами.
    const pathname = (req.url ?? '').split('?')[0]!;
    const file = files.get(pathname);
    if (!file) return false;
    res.writeHead(200, {
      'content-type': file.type,
      'content-length': file.body.length,
      'cache-control': pathname === '/' ? 'no-store' : 'public, max-age=31536000, immutable',
      ...(pathname === '/' ? { 'X-Parley-Guest-Client': '1', 'X-Parley-Guest-Entry': entry } : {}),
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'content-security-policy': policy,
    });
    res.end(req.method === 'HEAD' ? undefined : file.body);
    return true;
  };
}
