/**
 * Подставная служба Qwen для тестов общей песочницы (задача 12.9): вход, список моделей и модель на `127.0.0.1` под именами
 * `api.qwen.ai` и `auth.qwen.ai` со своим сертификатом. Прокси хоста — настоящий, подменены его разрешение имён и
 * соединение. Настоящий `~/.qwen` закрыт на чтение профилем, внешняя сеть — тоже.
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
const HUMAN = userInfo().homedir;
/** Программа человека: дом в тестах подменён, поэтому путь — из каталога пользователей. */
const QWEN = path.join(HUMAN, '.local', 'lib', 'qwen-code', 'bin', 'qwen');

/** Модель, которую Qwen берёт без выбора человека: с другой в списке службы он отказывается стартовать. */
const QWEN_MODEL = 'qwen3.8-max';

/** Запреты любого запуска настоящего `qwen` в тестах: дом Qwen человека и внешняя сеть. */
export const QWEN_TEST_LIMITS = `(deny file-read* file-write* (subpath "${path.join(HUMAN, '.qwen')}"))
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))`;
/** Метки запусков `own` закрыты, чтобы уборщик 12.6 не принял процесс под этим профилем за чужой запуск. */
const GUARD = `(version 1)(allow default)
(deny process-exec* (literal "/usr/bin/open") (literal "/usr/bin/osascript"))
(deny lsopen)
(deny mach-lookup (global-name-regex #"^com\\.apple\\.(lsd|coreservices)\\.") (global-name-regex #"^dev\\.parley\\.own\\."))
${QWEN_TEST_LIMITS}`;

/** Почему настоящий Qwen здесь не запустить, или `undefined`. */
export function qwenUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const guard = spawnSync(SANDBOX_EXEC, ['-p', GUARD, '/bin/sh', '-c', `/usr/bin/open 2>/dev/null; echo "code=$?"`], { encoding: 'utf8' });
  if (guard.stdout.trim() !== 'code=126') return `the browser guard does not work here: ${guard.stderr.trim()}`;
  const home = mkdtempSync(path.join(tmpdir(), 'qwen-version-'));
  const version = /\d+\.\d+\.\d+/.exec(spawnSync(SANDBOX_EXEC, ['-p', GUARD, QWEN, '--version'], { encoding: 'utf8', env: { HOME: home, QWEN_HOME: path.join(home, 'qwen'), PATH: '/usr/bin:/bin' } }).stdout ?? '')?.[0];
  rmSync(home, { recursive: true, force: true });
  if (version === undefined) return 'qwen is not installed';
  const min = OWN_COPY_MIN_VERSIONS.qwen!;
  return version.localeCompare(min, 'en', { numeric: true }) < 0 ? `qwen ${version} is older than ${min}` : undefined;
}

/**
 * Обёртка над настоящим `qwen`: в песочнице `own` и в служебном обновлении — как есть (вложенная песочница не запускается, а
 * запреты выше там добавлены к профилю), во всех прочих случаях — под `GUARD`.
 */
export async function guardedQwen(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const profile = path.join(dir, 'guard.sb');
  const file = path.join(dir, 'qwen');
  await fs.writeFile(profile, GUARD);
  await fs.writeFile(file, `#!/bin/sh\n[ "$PARLEY_OWN_SANDBOX" = 1 ] || [ -n "$QWEN_RUNTIME_DIR" ] && exec '${QWEN}' "$@"\nexec ${SANDBOX_EXEC} -f '${profile}' '${QWEN}' "$@"\n`, { mode: 0o700 });
  return file;
}

/** Ответ модели: вызов инструмента или текст. */
export type QwenAnswer = { call: string; args: object } | { text: string };
/** Функция зовётся, когда запрос пришёл: тест смотрит на живой запуск и отвечает. */
export type QwenStep = QwenAnswer | (() => Promise<QwenAnswer>);
export interface QwenLabRequest {
  messages: ReadonlyArray<{ role: string; content?: unknown }>;
  tools?: ReadonlyArray<{ function?: { name?: string } }>;
}
export interface QwenTokens { access_token: string; refresh_token: string; token_type: string; scope: string; expires_in: number; expiresAt: number }
export interface QwenLabOptions { status?: number; error?: object; retryAfter?: string; tokenStatus?: number; tokenDelayMs?: number }
export interface QwenLab {
  ca: string;
  caFile: string;
  /** Запросы хода к модели по порядку и токены, с которыми они пришли. */
  requests: QwenLabRequest[];
  tokens: string[];
  /** Все обращения: `<домен> <метод> <путь> <код>`. */
  log: string[];
  /** Новый вход; `leftSec` — сколько осталось до срока в файле. */
  issue(leftSec?: number): QwenTokens;
  /** Погасить все выданные токены доступа (`access`) или обновления (`refresh`), кроме `keep`. */
  revoke(kind: 'access' | 'refresh', keep?: string): void;
  startProxy(options: OwnProxyOptions): Promise<OwnProxy>;
  script(steps: readonly QwenStep[], options?: QwenLabOptions): void;
  close(): Promise<void>;
}

/** Файл входа с этими токенами. */
export const qwenLogin = (tokens: object): string => JSON.stringify({
  revision: 'lab-1', baseUrl: 'https://auth.qwen.ai', clientId: 'qwen-code-cli', models: [QWEN_MODEL],
  modelMetadata: [{ id: QWEN_MODEL, name: 'Lab', contextWindowSize: 262144 }], scenes: {}, tokens,
});
export const qwenShell = (command: string): QwenAnswer => ({ call: 'run_shell_command', args: { command, is_background: false, description: 'lab' } });
/** Выводы вызовов, которые CLI вернул модели. */
export const qwenOutputs = (requests: readonly QwenLabRequest[]): string =>
  JSON.stringify(requests.at(-1)?.messages.filter(message => message.role === 'tool').map(message => message.content) ?? []);
export const qwenTools = (request: QwenLabRequest): string[] => (request.tools ?? []).map(tool => tool.function?.name ?? '');

export async function startQwenLab(dir: string): Promise<QwenLab> {
  await fs.mkdir(dir, { recursive: true });
  const at = (name: string) => path.join(dir, name);
  await fs.writeFile(at('leaf.ext'), 'subjectAltName=DNS:*.qwen.ai\nextendedKeyUsage=serverAuth\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Parley test CA', '-keyout', at('ca-key.txt'), '-out', at('ca.txt')]);
  await exec('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=qwen', '-keyout', at('leaf-key.txt'), '-out', at('leaf-csr.txt')]);
  await exec('openssl', ['x509', '-req', '-in', at('leaf-csr.txt'), '-CA', at('ca.txt'), '-CAkey', at('ca-key.txt'), '-CAcreateserial', '-days', '2', '-extfile', at('leaf.ext'), '-out', at('leaf.txt')]);

  let steps: QwenStep[] = [];
  let options: QwenLabOptions = {};
  let issued = 0;
  const access = new Set<string>();
  const refresh = new Set<string>();
  const requests: QwenLabRequest[] = [];
  const tokens: string[] = [];
  const log: string[] = [];
  const issue = (leftSec = 900): QwenTokens => {
    const n = ++issued;
    const pair = { access_token: `fake-access-token-${n}-0123456789abcdef`, refresh_token: `fake-refresh-token-${n}-0123456789abcdef` };
    access.add(pair.access_token);
    refresh.add(pair.refresh_token);
    return { ...pair, token_type: 'Bearer', scope: 'model:invoke profile:read', expires_in: 900, expiresAt: Date.now() + leftSec * 1000 };
  };
  const server = createServer({ key: await fs.readFile(at('leaf-key.txt')), cert: await fs.readFile(at('leaf.txt')) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    const answer = async (): Promise<void> => {
      const url = req.url!.split('?')[0]!;
      const json = (status: number, body: unknown) => {
        log.push(`${req.headers.host} ${req.method} ${url} ${status}`);
        res.writeHead(status, { 'content-type': 'application/json', ...(status >= 400 && options.retryAfter !== undefined ? { 'retry-after': options.retryAfter } : {}) });
        res.end(JSON.stringify(body));
      };
      const body = Buffer.concat(chunks).toString('utf8');
      const token = (req.headers.authorization ?? '').replace('Bearer ', '');
      if (req.headers.host === 'auth.qwen.ai') {
        if (!url.endsWith('/token')) return json(404, {});
        const given = new URLSearchParams(body).get('refresh_token') ?? '';
        if (options.tokenDelayMs !== undefined) await new Promise(resolve => setTimeout(resolve, options.tokenDelayMs));
        if (options.tokenStatus !== undefined) return json(options.tokenStatus, { error: 'server_error' });
        // Настоящая служба может гасить прежний refresh-токен сразу: подставная гасит всегда.
        if (!refresh.delete(given)) return json(400, { error: 'invalid_grant', error_description: 'fake refusal' });
        return json(200, { ...issue(), expiresAt: undefined });
      }
      const refused = (): void => json(401, { error: { code: 'invalid_token', message: 'fake unauthorized' } });
      if (url.endsWith('/models') || url.endsWith('/models/scenes')) {
        if (!access.has(token)) return refused();
        return json(200, { data: url.endsWith('/scenes') ? {} : [{ id: QWEN_MODEL, display_name: 'Lab', context_window_tokens: 262144, input_modalities: ['text'] }] });
      }
      if (!url.endsWith('/chat/completions')) return json(404, {});
      requests.push(JSON.parse(body) as QwenLabRequest);
      tokens.push(token);
      if (options.status !== undefined) return json(options.status, { error: options.error ?? { code: 'fake', message: 'fake service error' } });
      if (!access.has(token)) return refused();
      const next = steps.shift() ?? { text: 'Lab turn finished.' };
      const step = typeof next === 'function' ? await next() : next;
      log.push(`${req.headers.host} ${req.method} ${url} 200`);
      const event = (extra: object) => `data: ${JSON.stringify({ id: `c${requests.length}`, object: 'chat.completion.chunk', created: 1, model: QWEN_MODEL, ...extra })}\n\n`;
      const chunk = (delta: object, finish: string | null) => event({ choices: [{ index: 0, delta, finish_reason: finish }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk('call' in step
        ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: step.call, arguments: JSON.stringify(step.args) } }] }
        : { role: 'assistant', content: step.text }, null));
      res.end(`${chunk({}, 'call' in step ? 'tool_calls' : 'stop')}${event({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}data: [DONE]\n\n`);
    };
    req.on('end', () => { answer().catch((error: unknown) => { log.push(`the scripted step failed: ${String(error)}`); res.destroy(error as Error); }); });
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
