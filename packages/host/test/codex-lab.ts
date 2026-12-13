/**
 * Подставной сервер Codex для тестов общей песочницы (задача 12.7): `chatgpt.com` на `127.0.0.1` со своим сертификатом и
 * выдуманный вход. Прокси хоста — настоящий, подменяются только его разрешение имён и соединение, поэтому наружу тест не
 * ходит никогда, а список доменов и журнал отказов проверяются как есть.
 */
import { execFile, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { OWN_COPY_MIN_VERSIONS, SANDBOX_EXEC } from '@parley/core';
import { startOwnProxy, type OwnProxy, type OwnProxyOptions } from '../src/own-sandbox/proxy.js';

const exec = promisify(execFile);

/** Выдуманный JWT: подписи и значений человека в нём нет. */
export const fakeJwt = (payload: object): string => `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.ZmFrZXNpZw`;
export const FAKE_REFRESH = 'fake-refresh-token-0123456789abcdef';
const ACCOUNT = 'acct-fake-0001';

/** Текст `auth.json` с выдуманным входом; `expSec` — сколько ещё живёт токен доступа. */
export function fakeCodexLogin(expSec = 10 * 24 * 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: ACCOUNT, chatgpt_plan_type: 'plus', chatgpt_user_id: 'user-fake' }, email: 'someone@example.com' };
  return JSON.stringify({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
    tokens: { id_token: fakeJwt({ ...claims, exp: now - 10 }), access_token: fakeJwt({ ...claims, exp: now + expSec }), refresh_token: FAKE_REFRESH, account_id: ACCOUNT },
  });
}

/** Почему настоящий Codex под `sandbox-exec` здесь не проверить; `undefined` — можно. */
export function codexUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
  if (probe.status !== 0) return `sandbox-exec unavailable: ${probe.stderr.trim()}`;
  const version = /\d+\.\d+\.\d+/.exec(spawnSync('codex', ['--version'], { encoding: 'utf8' }).stdout ?? '')?.[0];
  if (version === undefined) return 'codex is not installed';
  const at = (text: string) => text.split('.').map(Number);
  const [have, need] = [at(version), at(OWN_COPY_MIN_VERSIONS.codex!)];
  const differs = need.findIndex((part, index) => have[index] !== part);
  return differs !== -1 && have[differs]! < need[differs]! ? `codex ${version} is older than ${OWN_COPY_MIN_VERSIONS.codex}` : undefined;
}
/** Ответ модели: вызов `exec` (code mode), прямой вызов инструмента или текст. */
export type LabAnswer = { exec: string } | { custom: string; input: string } | { call: string; namespace?: string; args: object } | { text: string };
/** Функция зовётся, когда запрос пришёл: тест смотрит на живой запуск и отвечает. */
export type LabStep = LabAnswer | (() => Promise<LabAnswer>);

interface ToolRow { name?: string; type?: string; tools?: ToolRow[] }
export interface LabRequest { input: ReadonlyArray<{ type: string; tools?: ToolRow[]; output?: unknown }> }

export interface CodexLab {
  /** Корневой сертификат подставного сервера (PEM): добавляется к корням, которые CLI даёт хост. */
  ca: string;
  /** Запросы хода к модели по порядку. */
  requests: LabRequest[];
  /** Прокси хоста с подменённой сетью. */
  startProxy(options: OwnProxyOptions): Promise<OwnProxy>;
  /** `main` — по какому запросу узнаётся ход агента; по умолчанию — по вопросу человеку, который есть у сессии `own`. */
  script(steps: readonly LabStep[], options?: { unauthorized?: 'always' | 'turn'; limited?: boolean; main?: (request: LabRequest) => boolean }): void;
  close(): Promise<void>;
}

/** Команда оболочки через `exec` и её вывод — в ответ модели. */
export const labShell = (cmd: string): LabAnswer => ({ exec: `const r = await tools.exec_command({ cmd: ${JSON.stringify(cmd)}, yield_time_ms: 20000 }); text(r.output);` });
/** Выводы вызовов, которые CLI вернул модели. */
export const labOutputs = (requests: readonly LabRequest[]): string =>
  JSON.stringify(requests.at(-1)?.input.filter(item => item.type.endsWith('_output')).map(item => item.output) ?? []);

/** Имена инструментов верхнего уровня запроса. */
export const labTools = (request: LabRequest): string[] =>
  request.input.flatMap(item => item.tools ?? []).flatMap(tool => tool.tools ?? [tool]).map(tool => tool.name ?? tool.type ?? '');

export async function startCodexLab(dir: string): Promise<CodexLab> {
  await fs.mkdir(dir, { recursive: true });
  const at = (name: string) => path.join(dir, name);
  await fs.writeFile(at('leaf.ext'), 'subjectAltName=DNS:chatgpt.com\nextendedKeyUsage=serverAuth\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Parley test CA', '-keyout', at('ca-key.txt'), '-out', at('ca.txt')]);
  await exec('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=chatgpt.com', '-keyout', at('leaf-key.txt'), '-out', at('leaf-csr.txt')]);
  await exec('openssl', ['x509', '-req', '-in', at('leaf-csr.txt'), '-CA', at('ca.txt'), '-CAkey', at('ca-key.txt'), '-CAcreateserial', '-days', '2', '-extfile', at('leaf.ext'), '-out', at('leaf.txt')]);

  let steps: LabStep[] = [];
  let unauthorized: 'always' | 'turn' | undefined;
  let limited = false;
  let isMain = (request: LabRequest) => labTools(request).includes('request_user_input_async');
  const requests: LabRequest[] = [];
  const server = createServer({ key: await fs.readFile(at('leaf-key.txt')), cert: await fs.readFile(at('leaf.txt')) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    const answer = async (): Promise<void> => {
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const url = req.url!.split('?')[0]!;
      const turn = url.endsWith('/responses') && req.method === 'POST';
      if (unauthorized === 'always' || (unauthorized === 'turn' && turn)) return json(401, { error: { message: 'fake unauthorized', code: 'token_expired' } });
      if (url.endsWith('/wham/accounts/check')) {
        return json(200, {
          accounts: [{ id: ACCOUNT, name: 'Lab', plan_type: 'plus', structure: 'personal', is_deactivated: false, can_access_with_session: true, sso_connection_name: null,
            is_fedramp_compliant_workspace: false, profile_picture_url: null, workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT' }],
          account_ordering: [ACCOUNT], default_account_id: ACCOUNT,
        });
      }
      if (!turn) return json(404, {});
      if (limited) return json(429, { error: { type: 'usage_limit_reached', message: 'fake limit', plan_type: 'plus', resets_at: Math.floor(Date.now() / 1000) + 3600 } });
      const raw = Buffer.concat(chunks);
      const encoding = req.headers['content-encoding'];
      // `zstdDecompressSync` есть в Node 22.15, в типах проекта — ещё нет.
      const unzstd = (zlib as unknown as { zstdDecompressSync(data: Buffer): Buffer }).zstdDecompressSync;
      const body = JSON.parse((encoding === 'zstd' ? unzstd(raw) : encoding === 'gzip' ? zlib.gunzipSync(raw) : raw).toString('utf8')) as LabRequest;
      // Побочный запрос CLI (заголовок разговора) шагов сценария не тратит: полного набора инструментов в нём нет.
      const main = isMain(body);
      if (main) requests.push(body);
      const next = (main ? steps.shift() : undefined) ?? { text: 'Lab turn finished.' };
      const step = typeof next === 'function' ? await next() : next;
      const id = `${requests.length}-${steps.length}`;
      const item = 'text' in step ? { type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text: step.text }] }
        : 'exec' in step ? { type: 'custom_tool_call', id: `ctc_${id}`, call_id: `call_${id}`, name: 'exec', namespace: 'functions', input: step.exec, status: 'completed' }
        : 'custom' in step ? { type: 'custom_tool_call', id: `ctc_${id}`, call_id: `call_${id}`, name: step.custom, namespace: 'functions', input: step.input, status: 'completed' }
          : { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, name: step.call, ...(step.namespace === undefined ? {} : { namespace: step.namespace }), arguments: JSON.stringify(step.args) };
      const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 110 };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { id: `resp_${id}` } }, { type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: `resp_${id}`, usage } },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    };
    req.on('end', () => { answer().catch((error: unknown) => res.destroy(error as Error)); });
  });
  server.on('upgrade', (_req, socket) => { socket.end('HTTP/1.1 426 Upgrade Required\r\ncontent-length: 0\r\n\r\n'); });
  server.on('tlsClientError', () => {});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    ca: await fs.readFile(at('ca.txt'), 'utf8'), requests,
    startProxy: options => startOwnProxy({ ...options, lookup: async () => [{ address: '93.184.216.34', family: 4 }], connect: () => connect(port, '127.0.0.1') }),
    script(next, options = {}) {
      steps = [...next]; unauthorized = options.unauthorized; limited = options.limited === true; requests.length = 0;
      isMain = options.main ?? (request => labTools(request).includes('request_user_input_async'));
    },
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
