/**
 * Подставной Anthropic API для тестов общей песочницы (задача 12.11): `api.anthropic.com` на `127.0.0.1` со своим
 * сертификатом и выдуманный токен. Прокси хоста — настоящий, подменяются только его разрешение имён и соединение, поэтому
 * наружу тест не ходит никогда, а список доменов и журнал отказов проверяются как есть.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { startOwnProxy, type OwnProxy, type OwnProxyOptions } from '../src/own-sandbox/proxy.js';

const exec = promisify(execFile);

/** Выдуманный токен `claude setup-token`. */
export const FAKE_TOKEN = `sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`;

export type ClaudeAnswer = { text: string } | { call: string; args: object } | { stream: { parts: readonly string[]; partDelayMs: number } };
/** Шаг сценария; функция зовётся, когда CLI уже ждёт ответа. */
export type ClaudeStep = ClaudeAnswer | (() => Promise<ClaudeAnswer>);
export const claudeShell = (command: string): ClaudeAnswer => ({ call: 'Bash', args: { command, description: 'Lab step' } });
const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface Block { type: string; content?: unknown }
interface LabRequest { model: string; tools?: Array<{ name: string }>; messages: Array<{ content: string | Block[] }> }

/** Отказ сервера на запрос к модели: код, тело и заголовки, как у настоящего API. */
export interface ClaudeRefusal { status: number; type: string; message: string; headers?: Record<string, string> }
export const REVOKED: ClaudeRefusal = { status: 401, type: 'authentication_error', message: 'OAuth token has been revoked. Please obtain a new token.' };
export const WRONG_ORGANIZATION: ClaudeRefusal = { status: 403, type: 'permission_error', message: 'OAuth authentication is currently not allowed for this organization.' };
export const subscriptionLimit = (): ClaudeRefusal => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  return {
    status: 429, type: 'rate_limit_error', message: 'This request would exceed your account\'s rate limit.',
    headers: {
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-reset': reset, 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-5h-reset': reset,
      'anthropic-ratelimit-unified-5h-utilization': '1', 'retry-after': '3600',
    },
  };
};

export interface ClaudeLab {
  ca: string;
  caFile: string;
  /** Запросы основного хода (с инструментом `Bash`); побочные (заголовок разговора) — только в `hits`. */
  requests: LabRequest[];
  /** Все обращения: адрес без параметров и строка `authorization`. */
  hits: Array<{ url: string; authorization: string }>;
  /** Синтетические `message.id` ответов основных ходов, в порядке запросов — для сверки с `message_id` хука. */
  messageIds: string[];
  /** `Date.now()` сразу после записи ответа основного хода — граница «лаборатория дописала поток». */
  answerFinishedAt: number[];
  startProxy(options: OwnProxyOptions): Promise<OwnProxy>;
  script(steps: readonly ClaudeStep[], refusal?: ClaudeRefusal): void;
  close(): Promise<void>;
}

export const claudeTools = (request: LabRequest): string[] => (request.tools ?? []).map(tool => tool.name);
/** Ответы инструментов, которые CLI прислал модели. */
export const claudeOutputs = (requests: readonly LabRequest[]): string => requests.flatMap(request => request.messages)
  .flatMap(message => (Array.isArray(message.content) ? message.content : []))
  .filter(block => block.type === 'tool_result')
  .map(block => (typeof block.content === 'string' ? block.content : JSON.stringify(block.content))).join('\n');

export async function startClaudeLab(dir: string): Promise<ClaudeLab> {
  await fs.mkdir(dir, { recursive: true });
  const at = (name: string) => path.join(dir, name);
  await fs.writeFile(at('leaf.ext'), 'subjectAltName=DNS:api.anthropic.com\nextendedKeyUsage=serverAuth\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Parley test CA', '-keyout', at('ca-key.txt'), '-out', at('ca.txt')]);
  await exec('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=api.anthropic.com', '-keyout', at('leaf-key.txt'), '-out', at('leaf-csr.txt')]);
  await exec('openssl', ['x509', '-req', '-in', at('leaf-csr.txt'), '-CA', at('ca.txt'), '-CAkey', at('ca-key.txt'), '-CAcreateserial', '-days', '2', '-extfile', at('leaf.ext'), '-out', at('leaf.txt')]);

  let steps: ClaudeStep[] = [];
  let refusal: ClaudeRefusal | undefined;
  const requests: LabRequest[] = [];
  const hits: ClaudeLab['hits'] = [];
  const messageIds: string[] = [];
  const answerFinishedAt: number[] = [];
  const server = createServer({ key: await fs.readFile(at('leaf-key.txt')), cert: await fs.readFile(at('leaf.txt')) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    const answer = async (): Promise<void> => {
      const url = req.url!.split('?')[0]!;
      hits.push({ url, authorization: req.headers.authorization ?? '' });
      const fail = (status: number, type: string, message: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify({ type: 'error', error: { type, message } }));
      };
      if (url !== '/v1/messages' || req.method !== 'POST') return fail(404, 'not_found_error', 'lab');
      if (refusal !== undefined) return fail(refusal.status, refusal.type, refusal.message, refusal.headers);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as LabRequest;
      const main = claudeTools(body).includes('Bash');
      if (main) requests.push(body);
      const next = (main ? steps.shift() : undefined) ?? { text: 'Lab turn finished.' };
      const step = typeof next === 'function' ? await next() : next;
      const id = hits.length;
      const writeEvent = (event: Record<string, unknown> & { type: string }) => { res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`); };
      if ('stream' in step) {
        // Медленный многочастный текст: части уходят с паузой, чтобы хуки MessageDisplay шли до конца потока.
        if (main) messageIds.push(`msg_${id}`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        writeEvent({ type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        writeEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        for (const part of step.stream.parts) {
          writeEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } });
          if (step.stream.partDelayMs > 0) await delay(step.stream.partDelayMs);
        }
        writeEvent({ type: 'content_block_stop', index: 0 });
        writeEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
        writeEvent({ type: 'message_stop' });
        res.end();
        if (main) answerFinishedAt.push(Date.now());
        return;
      }
      if (main) messageIds.push(`msg_${id}`);
      const [start, delta] = 'text' in step
        ? [{ type: 'text', text: '' }, { type: 'text_delta', text: step.text }]
        : [{ type: 'tool_use', id: `toolu_${id}`, name: step.call, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(step.args) }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const event of [
        { type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: start }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'text' in step ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }, { type: 'message_stop' },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
      if (main) answerFinishedAt.push(Date.now());
    };
    req.on('end', () => { answer().catch((error: unknown) => res.destroy(error as Error)); });
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    ca: await fs.readFile(at('ca.txt'), 'utf8'), caFile: at('ca.txt'), requests, hits, messageIds, answerFinishedAt,
    startProxy: options => startOwnProxy({ ...options, lookup: async () => [{ address: '93.184.216.34', family: 4 }], connect: () => connect(port, '127.0.0.1') }),
    script(next, refuse) { steps = [...next]; refusal = refuse; requests.length = 0; hits.length = 0; messageIds.length = 0; answerFinishedAt.length = 0; },
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
