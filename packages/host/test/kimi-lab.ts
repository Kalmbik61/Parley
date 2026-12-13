/**
 * Подставной сервер Kimi для тестов общей песочницы (задача 12.8): вход, список моделей и модель на `127.0.0.1` под именами
 * `*.kimi.com` и `*.kimi.ai` со своим сертификатом. Прокси хоста — настоящий, подменяются только его разрешение имён и
 * соединение, поэтому наружу тест не ходит никогда, а список доменов и журнал отказов проверяются как есть.
 */
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { OWN_COPY_MIN_VERSIONS, SANDBOX_EXEC } from '@parley/core';
import { startOwnProxy, type OwnProxy, type OwnProxyOptions } from '../src/own-sandbox/proxy.js';

const exec = promisify(execFile);

/** Программа человека: дом в тестах подменён, поэтому путь — из каталога пользователей. Запускается, файлы рядом не читаются. */
const KIMI = path.join(userInfo().homedir, '.kimi-code', 'bin', 'kimi');
/**
 * CLI открывает адрес входа программой `open`. Ошибка теста не должна дойти до настоящего браузера ни при каком `PATH`.
 * Метки запусков закрыты, чтобы уборщик 12.6 не принял процесс под этим профилем за чужой запуск `own` и не убил его.
 */
const NO_BROWSER = `(version 1)(allow default)
(deny process-exec* (literal "/usr/bin/open") (literal "/usr/bin/osascript"))
(deny lsopen)
(deny mach-lookup (global-name-regex #"^com\\.apple\\.(lsd|coreservices)\\.") (global-name-regex #"^dev\\.parley\\.own\\."))`;

/** Почему настоящий Kimi здесь не запустить, или `undefined`. Без песочницы он не запускается вовсе: защита от браузера — она. */
export function kimiUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  // `open` без аргументов только печатает справку; под профилем он не должен запуститься.
  const guard = spawnSync(SANDBOX_EXEC, ['-p', NO_BROWSER, '/bin/sh', '-c', '/usr/bin/open 2>/dev/null; echo "code=$?"'], { encoding: 'utf8' });
  if (guard.stdout.trim() !== 'code=126') return `the browser guard does not work here: ${guard.stderr.trim()}`;
  // Даже `--version` распаковывает кэш CLI в дом.
  const home = mkdtempSync(path.join(tmpdir(), 'kimi-version-'));
  const env = { HOME: home, KIMI_CODE_HOME: path.join(home, 'kimi'), KIMI_CODE_NO_AUTO_UPDATE: '1' };
  const version = /\d+\.\d+\.\d+/.exec(spawnSync(SANDBOX_EXEC, ['-p', NO_BROWSER, KIMI, '--version'], { encoding: 'utf8', env }).stdout ?? '')?.[0];
  rmSync(home, { recursive: true, force: true });
  if (version === undefined) return 'kimi is not installed';
  const min = OWN_COPY_MIN_VERSIONS.kimi!;
  return version.localeCompare(min, 'en', { numeric: true }) < 0 ? `kimi ${version} is older than ${min}` : undefined;
}

/**
 * Обёртка над настоящим `kimi`: снаружи песочницы `own` — под профилем без браузера, внутри неё — как есть (вложенная
 * песочница не запускается, а LaunchServices закрыты профилем `own`).
 */
export async function guardedKimi(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const profile = path.join(dir, 'no-browser.sb');
  const file = path.join(dir, 'kimi');
  await fs.writeFile(profile, NO_BROWSER);
  await fs.writeFile(file, `#!/bin/sh\n[ "$PARLEY_OWN_SANDBOX" = 1 ] && exec '${KIMI}' "$@"\nexec ${SANDBOX_EXEC} -f '${profile}' '${KIMI}' "$@"\n`, { mode: 0o700 });
  return file;
}

/** Ответ модели: вызов инструмента или текст. */
export type KimiAnswer = { call: string; args: object } | { text: string };
/** Функция зовётся, когда запрос пришёл: тест смотрит на живой запуск и отвечает. */
export type KimiStep = KimiAnswer | (() => Promise<KimiAnswer>);

export interface KimiLabRequest {
  messages: ReadonlyArray<{ role: string; content?: unknown }>;
  tools?: ReadonlyArray<{ function?: { name?: string } }>;
}
export interface KimiToken { access_token: string; refresh_token: string; expires_at: number; scope: string; token_type: string; expires_in: number }

export interface KimiLab {
  /** Корневой сертификат подставного сервера (PEM) и его файл. */
  ca: string;
  caFile: string;
  /** Запросы хода к модели по порядку и токены, с которыми они пришли. */
  requests: KimiLabRequest[];
  tokens: string[];
  /** Все обращения: `<домен> <метод> <путь> <код>`. */
  log: string[];
  /** Новый вход; `leftSec` — сколько осталось до срока в файле. */
  issue(leftSec?: number): KimiToken;
  /** Погасить все выданные токены доступа (`access`) или обновления (`refresh`), кроме `keep`. */
  revoke(kind: 'access' | 'refresh', keep?: string): void;
  startProxy(options: OwnProxyOptions): Promise<OwnProxy>;
  script(steps: readonly KimiStep[], options?: KimiLabOptions): void;
  close(): Promise<void>;
}
export interface KimiLabOptions { limited?: boolean; expiresIn?: number; tokenDelayMs?: number; tokenStatus?: number }

export const kimiShell = (command: string): KimiAnswer => ({ call: 'Bash', args: { command, timeout: 60 } });
/** Выводы вызовов, которые CLI вернул модели. */
export const kimiOutputs = (requests: readonly KimiLabRequest[]): string =>
  JSON.stringify(requests.at(-1)?.messages.filter(message => message.role === 'tool').map(message => message.content) ?? []);
export const kimiTools = (request: KimiLabRequest): string[] => (request.tools ?? []).map(tool => tool.function?.name ?? '');

export async function startKimiLab(dir: string): Promise<KimiLab> {
  await fs.mkdir(dir, { recursive: true });
  const at = (name: string) => path.join(dir, name);
  await fs.writeFile(at('leaf.ext'), 'subjectAltName=DNS:*.kimi.com,DNS:*.kimi.ai\nextendedKeyUsage=serverAuth\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Parley test CA', '-keyout', at('ca-key.txt'), '-out', at('ca.txt')]);
  await exec('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=kimi', '-keyout', at('leaf-key.txt'), '-out', at('leaf-csr.txt')]);
  await exec('openssl', ['x509', '-req', '-in', at('leaf-csr.txt'), '-CA', at('ca.txt'), '-CAkey', at('ca-key.txt'), '-CAcreateserial', '-days', '2', '-extfile', at('leaf.ext'), '-out', at('leaf.txt')]);

  let steps: KimiStep[] = [];
  let options: KimiLabOptions = {};
  let issued = 0;
  const access = new Set<string>();
  const refresh = new Set<string>();
  const requests: KimiLabRequest[] = [];
  const tokens: string[] = [];
  const log: string[] = [];
  const issue = (leftSec?: number): KimiToken => {
    const n = ++issued;
    const token = { access_token: `fake-access-token-${n}-0123456789abcdef`, refresh_token: `fake-refresh-token-${n}-0123456789abcdef` };
    access.add(token.access_token);
    refresh.add(token.refresh_token);
    const expiresIn = options.expiresIn ?? 900;
    return { ...token, expires_at: Math.floor(Date.now() / 1000) + (leftSec ?? expiresIn), scope: 'kimi-code', token_type: 'Bearer', expires_in: expiresIn };
  };
  const server = createServer({ key: await fs.readFile(at('leaf-key.txt')), cert: await fs.readFile(at('leaf.txt')) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    const answer = async (): Promise<void> => {
      const url = req.url!.split('?')[0]!;
      const json = (status: number, body: unknown) => {
        log.push(`${req.headers.host} ${req.method} ${url} ${status}`);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const body = Buffer.concat(chunks).toString('utf8');
      const token = (req.headers.authorization ?? '').replace('Bearer ', '');
      if (url === '/api/oauth/token') {
        // Опрос входа с устройства: человек ещё не подтвердил.
        if (new URLSearchParams(body).has('device_code')) return json(400, { error: 'authorization_pending' });
        const given = new URLSearchParams(body).get('refresh_token') ?? '';
        if (options.tokenDelayMs !== undefined) await new Promise(resolve => setTimeout(resolve, options.tokenDelayMs));
        if (options.tokenStatus !== undefined) return json(options.tokenStatus, { error: 'server_error' });
        if (!refresh.delete(given)) return json(401, { error: 'invalid_grant', error_description: 'fake refusal' });
        return json(200, { ...issue(), expires_at: undefined });
      }
      if (url === '/api/oauth/device_authorization') {
        return json(200, { user_code: 'FAKE-CODE', device_code: 'fake-device', verification_uri: 'https://auth.kimi.com/fake', verification_uri_complete: 'https://auth.kimi.com/fake?c=1', expires_in: 600, interval: 5 });
      }
      if (url.endsWith('/models')) {
        if (!access.has(token)) return json(401, { error: { message: 'fake unauthorized' } });
        return json(200, { data: [{ id: 'lab-model', display_name: 'Lab', limit: { context: 200000 }, supports_tool_use: true }] });
      }
      if (!url.endsWith('/chat/completions')) return json(404, {});
      requests.push(JSON.parse(body) as KimiLabRequest);
      tokens.push(token);
      if (options.limited === true) return json(429, { error: { message: 'fake usage limit', type: 'exceeded_current_quota_error' } });
      if (!access.has(token)) return json(401, { error: { message: 'fake unauthorized', type: 'invalid_authentication_error' } });
      const next = steps.shift() ?? { text: 'Lab turn finished.' };
      const step = typeof next === 'function' ? await next() : next;
      log.push(`${req.headers.host} ${req.method} ${url} 200`);
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'lab-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk('call' in step
        ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: step.call, arguments: JSON.stringify(step.args) } }] }
        : { role: 'assistant', content: step.text }, null));
      res.end(`${chunk({}, 'call' in step ? 'tool_calls' : 'stop')}data: [DONE]\n\n`);
    };
    req.on('end', () => { answer().catch((error: unknown) => res.destroy(error as Error)); });
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    ca: await fs.readFile(at('ca.txt'), 'utf8'), caFile: at('ca.txt'), requests, tokens, log, issue,
    revoke(kind, keep) {
      const set = kind === 'access' ? access : refresh;
      set.clear();
      if (keep !== undefined) set.add(keep);
    },
    startProxy: given => startOwnProxy({ ...given, lookup: async () => [{ address: '93.184.216.34', family: 4 }], connect: () => connect(port, '127.0.0.1') }),
    script(next, given = {}) { steps = [...next]; options = given; for (const list of [requests, tokens, log]) list.length = 0; },
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
