/**
 * Приёмник инструментов автономного запуска агента (план агентов, задача 2.3): `POST /agent-run/<имя>` и
 * `POST /agent-run/list` на том же сервере 127.0.0.1, что принимает хуки (`hooks/hook-server.ts`, параметр `routes`),
 * по одному точному пути на каждое имя из `AGENT_RUN_TOOL_NAMES`. Это граница безопасности запуска: модель без
 * встроенных инструментов может только то, что здесь откроет запись допуска её токена.
 *
 * Порядок проверок вызова — договор, раньше исполнения идут только отказы: 1) токена нет или он ничей — 401;
 * 2) `list` — 200 со списком из записи допуска; 3) инструмента нет в допуске — 403; 4) итог уже записан — 409;
 * 5) вызовов `RUN_TOOL_CALLS_MAX` и это не `finish` — 429; 6) тело больше 1 МиБ — 413, не объект JSON — 400;
 * 7) `finish` обрабатывает сам маршрут; 8) остальное: `reserve` резервирует вызов (при отказе — тот же 429) и уходит исполнителю, исход пишет `recordTool`.
 * Отказы доступа и формата идут без тела и закрывают соединение, как у приёмника помощника; 409 и 429 несут текст
 * для модели. Список инструментов берётся только из записи допуска на хосте, не из запроса.
 *
 * Журнал — одна строка на вызов: запуск, инструмент и статус; аргументов и токена в нём нет.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_RUN_TOOL_NAMES } from '@parley/core';
import type { RunJournal } from './runs.js';
import type { Log } from '../log.js';
import { RUN_TOOL_CALLS_MAX, type RunAdmission, type RunFinish, type RunTokens } from './run-tokens.js';

/** Основа путей приёмника; адрес для `PARLEY_AGENT_RUN_URL` — `<origin сервера хуков>/agent-run`. */
export const AGENT_RUN_PATH = '/agent-run';
/** Предел тела вызова: аргументы инструментов — короткие строки. */
export const AGENT_RUN_BODY_LIMIT = 1024 * 1024;
const FINISH_SUMMARY_MAX = 2000;
const FINISH_OUTCOMES: readonly string[] = ['done', 'nothing', 'needs_human'];

export type RunToolReply = { status: number; body: { text: string } | { error: string } };

export interface RunEndpointOptions {
  log: Log;
  tokens: RunTokens;
  journal?: Pick<RunJournal, 'beginTool' | 'endTool'>;
  /** Исполняет инструмент (не `finish`) для вызывающего запуска; допуск проверен приёмником. */
  tool(name: string, args: Record<string, unknown>, caller: RunAdmission): Promise<RunToolReply>;
}

export interface RunEndpoint {
  /** Маршруты для `routes` сервера хуков: `/agent-run/list` и `/agent-run/<имя>` → обработчик. */
  routes(): Record<string, (req: IncomingMessage, res: ServerResponse) => void>;
}

const headerOf = (req: IncomingMessage, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asFinish = (args: Record<string, unknown>): RunFinish | null =>
  typeof args.outcome === 'string' &&
  FINISH_OUTCOMES.includes(args.outcome) &&
  typeof args.summary === 'string' &&
  args.summary.length <= FINISH_SUMMARY_MAX
    ? { outcome: args.outcome as RunFinish['outcome'], summary: args.summary }
    : null;

export function createRunEndpoint(options: RunEndpointOptions): RunEndpoint {
  const { log, tokens } = options;
  /** Запуски, чей последний шаг журнала — отказ по пределу: следующие такие отказы подряд шагов не пишут. */
  const limited = new Set<string>();

  const authenticate = (header: string | undefined): RunAdmission | null => {
    const bearer = header?.startsWith('Bearer ') === true ? header.slice('Bearer '.length).trim() : '';
    return bearer === '' ? null : tokens.admissionOf(bearer);
  };

  /** Отказ без тела; соединение закрывается — недочитанное тело дальше не читается. */
  function refuse(req: IncomingMessage, res: ServerResponse, status: 400 | 401 | 403 | 413, reason: string, runId?: string): void {
    if (!res.headersSent) {
      log.warn('вызов инструмента запуска агента отклонён', { status, reason, ...(runId === undefined ? {} : { runId }) });
      res.writeHead(status, { 'Content-Length': '0', Connection: 'close' });
    }
    res.end(() => req.socket.destroy());
  }

  function reply(res: ServerResponse, status: number, body: { text: string } | { error: string } | { tools: string[] }): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) });
    res.end(payload);
  }

  function handle(name: string, req: IncomingMessage, res: ServerResponse): void {
    // 1. Токена нет или он ничей.
    const authorization = headerOf(req, 'authorization');
    const caller = authenticate(authorization);
    // Запуск мог кончиться, пока шёл запрос: его фильтр журнала уже снят, текст запроса и ответа писать нельзя.
    const live = (): boolean => authenticate(authorization) !== null;
    if (caller === null) {
      refuse(req, res, 401, 'token');
      return;
    }
    // 2. Список инструментов — из записи допуска; тело запроса не читается и ничего не решает.
    if (name === 'list') {
      reply(res, 200, { tools: [...caller.tools] });
      return;
    }
    // 3. Инструмента нет в допуске: исполнения нет.
    if (!caller.tools.includes(name)) {
      refuse(req, res, 403, 'tool', caller.runId);
      return;
    }
    const isFinish = name === 'finish';
    // 4. Итог уже записан.
    if (tokens.peek(caller.runId).finish !== null) {
      log.warn('вызов инструмента запуска агента отклонён', { status: 409, reason: 'finished', runId: caller.runId });
      reply(res, 409, { error: 'The run has already finished.' });
      return;
    }
    const begin = (args?: Record<string, unknown>) => {
      limited.delete(caller.runId);
      tokens.flushNote(caller.runId);
      return options.journal?.beginTool(caller.runId, name, args);
    };
    const end = (seq: number | null | undefined, ok: boolean, output: string): void => {
      if (seq != null) options.journal?.endTool(caller.runId, seq, ok, live() ? output : '');
    };
    const limit = (): void => {
      // Шаг «limit» пишется один на серию: иначе агент, повторяющий вызов, растил бы журнал без предела («step 215 of at most 200»).
      const seq = limited.has(caller.runId) ? null : begin();
      log.warn('вызов инструмента запуска агента отклонён', { status: 429, reason: 'calls', runId: caller.runId });
      reply(res, 429, { error: 'Tool call limit reached. Call finish now.' });
      end(seq, false, 'limit');
      limited.add(caller.runId);
    };
    // 5. Ранний отказ по пределу вызовов, без чтения тела; `finish` разрешён и после него. Окончательный счёт — `reserve` в п. 8.
    if (!isFinish && tokens.peek(caller.runId).calls >= RUN_TOOL_CALLS_MAX) {
      limit();
      return;
    }
    // 6. Тело: не больше 1 МиБ и объект JSON.
    const declared = Number(headerOf(req, 'content-length') ?? '0');
    if (Number.isFinite(declared) && declared > AGENT_RUN_BODY_LIMIT) {
      refuse(req, res, 413, 'body-size', caller.runId);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > AGENT_RUN_BODY_LIMIT) {
        rejected = true;
        chunks.length = 0;
        req.pause();
        refuse(req, res, 413, 'body-size', caller.runId);
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      rejected = true;
    });
    req.on('end', () => {
      if (rejected) return;
      const text = Buffer.concat(chunks, size).toString('utf8');
      let args: unknown = {};
      try {
        if (text.trim() !== '') args = JSON.parse(text);
      } catch {
        refuse(req, res, 400, 'json', caller.runId);
        return;
      }
      if (!isRecord(args)) {
        refuse(req, res, 400, 'json', caller.runId);
        return;
      }
      if (!live()) {
        refuse(req, res, 401, 'token', caller.runId);
        return;
      }
      // 7. `finish` — на самом маршруте, исполнителю он не уходит.
      if (isFinish) {
        const seq = begin(args);
        const finishReply = (status: number, body: RunToolReply['body']): void => {
          reply(res, status, body);
          end(seq, status === 200, 'text' in body ? body.text : body.error);
        };
        const finish = asFinish(args);
        if (finish === null) {
          log.warn('вызов инструмента запуска агента отклонён', { status: 400, reason: 'finish-fields', runId: caller.runId });
          finishReply(400, { error: `finish needs outcome (done, nothing or needs_human) and a summary of up to ${FINISH_SUMMARY_MAX} characters.` });
          return;
        }
        if (!tokens.recordFinish(caller.runId, finish)) {
          finishReply(409, { error: 'The run has already finished.' });
          return;
        }
        log.info('инструмент запуска агента', { runId: caller.runId, tool: name, status: 200 });
        finishReply(200, { text: 'Recorded. End your turn now.' });
        return;
      }
      // 8. Остальное — исполнителю. Вызов резервируется синхронно, прямо перед исполнением: параллельные вызовы на
      // границе предела не проходят вместе. Отказ по телу вызов не тратит, потому что тело уже разобрано выше.
      if (!tokens.reserve(caller.runId)) {
        limit();
        return;
      }
      // Исход пишет хост, а не модель.
      const seq = begin(args);
      void options
        .tool(name, args, caller)
        .catch((): RunToolReply => ({ status: 500, body: { error: 'The tool failed.' } }))
        .then((result) => {
          tokens.recordTool(caller.runId, name, result.status >= 200 && result.status < 300);
          log.info('инструмент запуска агента', { runId: caller.runId, tool: name, status: result.status });
          reply(res, result.status, result.body);
          end(seq, result.status >= 200 && result.status < 300, 'text' in result.body ? result.body.text : result.body.error);
        });
    });
  }

  return {
    routes: () =>
      Object.fromEntries(
        ['list', ...AGENT_RUN_TOOL_NAMES].map((name) => [`${AGENT_RUN_PATH}/${name}`, (req: IncomingMessage, res: ServerResponse) => handle(name, req, res)]),
      ),
  };
}
