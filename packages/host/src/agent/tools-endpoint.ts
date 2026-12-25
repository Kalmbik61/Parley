import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  AGENT_TOOLS_REQUEST_BYTES,
  createToolRunner,
  type FeedTool,
  type McpContext,
  type McpServerRecord,
  type RemoteToolRequest,
  type RemoteToolResponse,
  type ToolLaunch,
  type ToolRunner,
} from '@parley/core';
import { refKey, type SessionRef } from '@parley/protocol';
import type { TaskGate } from '../backlog/task-migration.js';
import type { ConsentsService } from '../consents/consents-service.js';
import type { Log } from '../log.js';
import { createSessionMcpBroker } from '../mcp-broker/session-tools.js';
import { GUEST_TOOL_REFUSED, isSandboxedGuestRef } from './own-guard.js';
import type { WorksService } from '../works/works-service.js';

/**
 * Сколько после конца вызова хост помнит его результат по `callId` (спека хранилища 6.4): клиент повторяет запрос с тем же
 * `callId`, когда потерял ответ, и должен получить сохранённый результат, а не второе исполнение записи.
 */
export const CALL_REPLAY_TTL_MS = 10 * 60_000;

/** Сколько вызовов на сессию хост помнит; сверх этого первым забывается самый давний. */
export const CALL_REPLAY_LIMIT = 256;

/** `callId` клиента — UUID; длиннее хост не принимает: ключи держатся в памяти до десяти минут. */
const CALL_ID_MAX_CHARS = 128;

/**
 * Инструменты, видящие отмену. Чтение карты и ожидание письма можно начать заново; внешний MCP-инструмент
 * мог успеть выполнить действие до отмены, поэтому повтор получает сохранённый исход.
 */
const CANCELLABLE_TOOLS: ReadonlyMap<string, 'discard' | 'replay'> = new Map([
  ['wait_for', 'discard'],
  ['get_map', 'discard'],
  ['mcp_call', 'replay'],
]);

type CallResult = Awaited<ReturnType<ToolRunner['call']>>;

/** Вызов в памяти сессии: его результат и когда он кончился; от конца отсчитывается срок памяти. */
interface CallRecord {
  result: Promise<CallResult>;
  /** `null` — вызов ещё идёт: пока он идёт, он не устаревает. */
  settledAt: number | null;
}

/** Исполнитель одной сессии и память её вызовов. */
interface SessionTools {
  /** Снимок запуска, для которого собран исполнитель: другой снимок — другой исполнитель. */
  launchKey: string;
  /** Сам снимок: его отдаёт `launchOf`, чтобы путь пакета комнаты собрал те же возможности запуска, что и вызовы этой сессии. */
  launch: ToolLaunch;
  runner: Promise<ToolRunner>;
  calls: Map<string, CallRecord>;
}

/** Запрос неверной формы: отказ маршрута `bad_request`, а не ошибка инструмента. */
class BadRequest extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Снимок запуска из тела запроса. Берутся только четыре известных поля нужных типов: остальное (чужие поля, которыми
 * запрос мог бы подменить сессию или канал) в контекст исполнителя не попадает. `launch.toolProfile` берётся только
 * точным `own`; любое другое значение без отказа отбрасывается: прежний `short` присылают MCP-серверы сессий, запущенных
 * до снятия короткого профиля. Границу `own` держит запись сессии на хосте, а не это поле.
 */
function parseLaunch(value: unknown): ToolLaunch {
  if (!isRecord(value)) throw new BadRequest('launch must be an object.');
  const launch: ToolLaunch = {};
  for (const key of ['skillNavigator', 'skillListReduced'] as const) {
    const flag = value[key];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') throw new BadRequest(`launch.${key} must be a boolean.`);
    launch[key] = flag;
  }
  for (const key of ['nativeContextRevision', 'agentRevision'] as const) {
    const revision = value[key];
    if (revision === undefined) continue;
    if (typeof revision !== 'string') throw new BadRequest(`launch.${key} must be a string.`);
    launch[key] = revision;
  }
  if (value['toolProfile'] === 'own') launch.toolProfile = 'own';
  return launch;
}

function parseRequest(text: string): RemoteToolRequest {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequest('The request body is not JSON.');
  }
  if (!isRecord(body)) throw new BadRequest('The request body must be a JSON object.');
  const launch = parseLaunch(body['launch']);
  if (body['op'] === 'list') return { op: 'list', launch };
  if (body['op'] !== 'call') throw new BadRequest('op must be "list" or "call".');
  const name = body['name'];
  const args = body['args'];
  const meta = body['meta'];
  const callId = body['callId'];
  if (typeof name !== 'string' || name === '') throw new BadRequest('name must be a nonempty string.');
  if (!isRecord(args)) throw new BadRequest('args must be an object.');
  if (meta !== undefined && !isRecord(meta)) throw new BadRequest('meta must be an object.');
  if (typeof callId !== 'string' || callId === '' || callId.length > CALL_ID_MAX_CHARS) {
    throw new BadRequest(`callId must be a string of 1 to ${CALL_ID_MAX_CHARS} characters.`);
  }
  return { op: 'call', launch, name, args, ...(meta === undefined ? {} : { meta }), callId };
}

/** Сбой самого исполнителя (его `call` ошибок не бросает) — ошибка инструмента, как и любая другая. */
const toolFailure = (error: unknown): CallResult => ({
  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  isError: true,
});

/**
 * Маршрут `POST /agent/tools` на сервере хуков (спека хранилища 6.3, 6.4, 6.9, этап 1): агент не открывает карту сам, а
 * пересылает `tools/list` и `tools/call` хосту (`createRemoteToolRunner` в core), и хост исполняет их тем же
 * `createToolRunner` в своём процессе — карту пишет только он. Токен — тот же, что у `/agent/sessions`: сессию (проект,
 * работу, сессию) задаёт он, а не тело запроса.
 *
 * Ответы. Нет токена — 401, тело больше `AGENT_TOOLS_REQUEST_BYTES` — 413, и то и другое без тела. Всё остальное — 200 и
 * конверт `{ ok, result | error }`: ошибка самого инструмента едет внутри `result` (`isError`), `ok: false` — отказ
 * маршрута (`bad_request` для неверной формы, `internal` для сбоя хоста). Никогда не 404: клиент читает 404 как «у этого
 * хоста нет маршрута» и навсегда уходит на прямое чтение карты (6.5).
 *
 * Исполнитель создаётся на сессию и живёт, пока снимок запуска (`launch`) тот же; новый снимок — новый исполнитель.
 *
 * Каждый отказ маршрута — 401, 413, `bad_request`, `internal` — хост пишет в журнал предупреждением с причиной, но без
 * тела запроса и токена (спека хранилища 6.4): иначе неверный маршрут или сбой сборки исполнителя видел бы один агент.
 *
 * Повтор (6.4): вызов с уже виденным `callId` отдаёт тот же результат — и идущему, и законченному. Запоминание — на
 * `CALL_REPLAY_TTL_MS` после конца вызова, не больше `CALL_REPLAY_LIMIT` на сессию. Если клиент ушёл до ответа,
 * `wait_for` и `get_map` отменяются и могут быть повторены. `mcp_call` тоже отменяется, но его результат остаётся:
 * внешний сервер мог уже выполнить действие. Остальные вызовы сохраняют запись, пока идут и после конца.
 */
export function createToolsEndpoint(options: {
  authenticate(req: IncomingMessage): SessionRef | undefined;
  contextFor(ref: SessionRef, launch: ToolLaunch): Promise<McpContext>;
  /** Журнал хоста: сюда идут отказы маршрута с причиной. */
  log: Log;
  /** Барьер перевода бэклога: вызов считается операцией своего проекта до последней записи. Ждущие вызовы не считаются. */
  gate?: Pick<TaskGate, 'run'>;
  /** Обновления worktree для живых подключений к серверам MCP. */
  onWorksChange?: WorksService['onChange'];
  now?: () => number;
  /** OAuth-провайдер хоста для серверов реестра с `auth: 'oauth'`. */
  authProvider?: (record: McpServerRecord) => OAuthClientProvider;
  requestMcpCall?: ConsentsService['requestMcpCall'];
  requestMcpElicitation?: ConsentsService['requestMcpElicitation'];
  openElicitationUrl?: (url: string, signal: AbortSignal) => Promise<void>;
  onMcpCall?(ref: SessionRef, item: FeedTool): void;
  /**
   * The process generation of the session when a request arrives (`ActivityService.processGeneration`); it goes back to
   * `onList` with the answer, so a list asked by a replaced process does not count for its successor.
   */
  generationOf?(ref: SessionRef): number | null;
  /**
   * The session's MCP server got its tool list answered: its agent's MCP client is connected (Qwen readiness, spec 3.4).
   * Called only after the 200 answer went out, with the generation taken when the request arrived.
   */
  onList?(ref: SessionRef, generation: number | null, names: readonly string[]): void;
}): {
  handle(req: IncomingMessage, res: ServerResponse): void;
  forget(ref: SessionRef): void;
  /** Последний снимок запуска, который процесс MCP этой сессии прислал по своему токену; `undefined` — ещё не обращался или токен снят. */
  launchOf(ref: SessionRef): ToolLaunch | undefined;
  /** Сервер реестра изменился (сохранён, включён/выключен, удалён, проверен, вход выполнен): снять `failing` и закрыть его соединения. */
  mcpServerChanged(serverId: string): Promise<void>;
} {
  const { log } = options;
  const now = options.now ?? Date.now;
  const mcpBroker = createSessionMcpBroker(log, {
    ...(options.requestMcpElicitation === undefined ? {} : { requestMcpElicitation: options.requestMcpElicitation }),
    ...(options.openElicitationUrl === undefined ? {} : { openElicitationUrl: options.openElicitationUrl }),
    ...(options.requestMcpCall === undefined ? {} : { requestMcpCall: options.requestMcpCall }),
    ...(options.onWorksChange === undefined ? {} : { onWorksChange: options.onWorksChange }),
    ...(options.onMcpCall === undefined ? {} : { onCall: options.onMcpCall }),
    ...(options.authProvider === undefined ? {} : { authProvider: options.authProvider }),
    now,
  });
  const sessions = new Map<string, SessionTools>();

  function toolsOf(ref: SessionRef, launch: ToolLaunch): SessionTools {
    const key = refKey(ref);
    const launchKey = JSON.stringify([launch.skillNavigator, launch.skillListReduced, launch.nativeContextRevision, launch.agentRevision]);
    const known = sessions.get(key);
    if (known !== undefined && known.launchKey === launchKey) return known;
    const created: SessionTools = {
      launchKey,
      launch,
      runner: options.contextFor(ref, launch).then(context =>
        createToolRunner({ ...context, mcpBroker: mcpBroker.forSession(ref) })),
      calls: new Map(),
    };
    // Не собрался — запись не держится: следующий запрос попробует снова, а не получит тот же отказ.
    created.runner.catch(() => {
      if (sessions.get(key) === created) sessions.delete(key);
    });
    sessions.set(key, created);
    return created;
  }

  /** Вызов по `callId`: виденный отдаёт тот же результат, новый запускается. */
  function callOf(
    ref: SessionRef,
    tools: SessionTools,
    runner: ToolRunner,
    request: Extract<RemoteToolRequest, { op: 'call' }>,
    controller: AbortController,
  ): CallRecord {
    const at = now();
    const known = tools.calls.get(request.callId);
    if (known !== undefined) {
      if (known.settledAt === null || at - known.settledAt < CALL_REPLAY_TTL_MS) return known;
      tools.calls.delete(request.callId);
    }
    // Срок и потолок проверяются при записи нового вызова: отдельного таймера у памяти нет.
    for (const [callId, record] of tools.calls) {
      if (record.settledAt !== null && at - record.settledAt >= CALL_REPLAY_TTL_MS) tools.calls.delete(callId);
    }
    for (const callId of tools.calls.keys()) {
      if (tools.calls.size < CALL_REPLAY_LIMIT) break;
      tools.calls.delete(callId);
    }
    const run = (): Promise<CallResult> => runner.call(request.name, request.args, request.meta, controller.signal, request.callId);
    const record: CallRecord = {
      settledAt: null,
      result: (options.gate === undefined || CANCELLABLE_TOOLS.has(request.name) ? run() : options.gate.run([ref.projectPath], run)).then(
        (result) => {
          record.settledAt = now();
          return result;
        },
        (error: unknown) => {
          record.settledAt = now();
          return toolFailure(error);
        },
      ),
    };
    // Безопасно повторяемый вызов забываем только при обрыве до ответа. Уже законченный выдаёт сохранённый исход.
    if (CANCELLABLE_TOOLS.get(request.name) === 'discard') {
      controller.signal.addEventListener(
        'abort',
        () => {
          if (record.settledAt === null && tools.calls.get(request.callId) === record) tools.calls.delete(request.callId);
        },
        { once: true },
      );
    }
    tools.calls.set(request.callId, record);
    return record;
  }

  return {
    handle(req, res) {
      /** Отказ без тела; соединение закрывается, недочитанное тело дальше не читается. Причина идёт в журнал, не клиенту. */
      const refuse = (status: 401 | 413, reason: string): void => {
        log.warn('agent tools: request refused', { status, reason });
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(status, { Connection: 'close' });
          res.end();
        }
        req.resume();
      };
      /** `true` — the 200 answer went out to the same session; `false` — the client left or the token was revoked. */
      const reply = (body: RemoteToolResponse): boolean => {
        if (res.writableEnded || res.destroyed) return false;
        // Токен могли снять, пока вызов шёл: ответ без права на него не уходит (как у соседних маршрутов).
        const now = options.authenticate(req);
        if (now === undefined || ref === undefined || refKey(now) !== refKey(ref)) {
          refuse(401, 'the session token was revoked while the call ran');
          return false;
        }
        const text = JSON.stringify(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(text);
        return true;
      };

      const ref = options.authenticate(req);
      if (ref === undefined) return refuse(401, 'no valid session token');
      // The process that sent this request: a restart while it runs makes its answer another generation's.
      const generation = options.generationOf?.(ref) ?? null;
      if (Number(req.headers['content-length'] ?? 0) > AGENT_TOOLS_REQUEST_BYTES) return refuse(413, 'the declared Content-Length is over the limit');

      // Клиент закрыл соединение, не дождавшись ответа (агент прервал ход, срок запроса вышел): его вызов отменяется.
      // `res`, а не `req`: `req` закрывается сразу после чтения тела (Node 22), а не с уходом клиента.
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });

      const chunks: Buffer[] = [];
      let size = 0;
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        size += chunk.length;
        if (size > AGENT_TOOLS_REQUEST_BYTES) {
          rejected = true;
          chunks.length = 0;
          refuse(413, 'the body outgrew the limit while streaming');
          return;
        }
        chunks.push(chunk);
      });
      req.on('error', () => {
        rejected = true;
      });
      req.on('end', () => {
        if (rejected) return;
        void (async () => {
          try {
            if (options.authenticate(req) === undefined) return refuse(401, 'the session token was revoked before the body was read');
            const request = parseRequest(Buffer.concat(chunks, size).toString('utf8'));
            // Проверка записи предшествует даже воспроизведению сохранённого ответа.
            let guest: boolean;
            try {
              guest = await isSandboxedGuestRef(ref);
            } catch (error) {
              if (request.op === 'list') throw error;
              reply({ ok: true, result: toolFailure(error) });
              return;
            }
            if (guest) {
              reply({ ok: true, result: request.op === 'list' ? { tools: [] } : toolFailure(GUEST_TOOL_REFUSED) });
              return;
            }
            const tools = toolsOf(ref, request.launch);
            const runner = await tools.runner;
            // Клиент ушёл, пока собирался исполнитель: начинать вызов, ответ на который некому прочесть, незачем.
            if (controller.signal.aborted) return;
            if (request.op === 'list') {
              const tools = await runner.list();
              // The client left while the list ran: nobody got the tools, the MCP client is not connected.
              if (controller.signal.aborted) return;
              if (!reply({ ok: true, result: { tools } })) return;
              try {
                options.onList?.(ref, generation, tools.map(tool => tool.name));
              } catch (error) {
                log.warn('tools list listener failed', { error: String(error) });
              }
              return;
            }
            reply({ ok: true, result: await callOf(ref, tools, runner, request, controller).result });
            return;
          } catch (error) {
            const code = error instanceof BadRequest ? 'bad_request' : 'internal';
            const message = error instanceof Error ? error.message : String(error);
            // В журнал — код, причина и сессия; тело запроса не идёт.
            log.warn('agent tools: request refused', { code, reason: message, projectPath: ref.projectPath, workId: ref.workId, sessionId: ref.sessionId });
            reply({ ok: false, error: { code, message } });
          }
        })();
      });
    },
    forget(ref) {
      sessions.delete(refKey(ref));
      void mcpBroker.closeSession(ref).catch(() => log.warn('could not close MCP connections for session'));
    },
    launchOf(ref) {
      const known = sessions.get(refKey(ref));
      return known === undefined ? undefined : { ...known.launch };
    },
    mcpServerChanged(serverId) {
      return mcpBroker.resetServer(serverId);
    },
  };
}
