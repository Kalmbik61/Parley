/**
 * Режим запуска `parley-mcp` (план агентов, задача 2.1): сервер MCP для автономного запуска агента. Сам ничего не
 * исполняет: каждый вызов — один POST в маршрут хоста `/agent-run/<имя>` с токеном запуска, запасного пути при
 * недоступном хосте нет. Список инструментов тоже даёт хост (`/agent-run/list`): он сам решает, что открыто запуску.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { envValue } from '../names.js';
import { AGENT_RUN_MCP_NAME, AGENT_RUN_TOOLS, AGENT_RUN_TOOL_NAMES } from './run-tools.js';

export interface AgentRunServerOptions {
  /** База маршрута хоста (`PARLEY_AGENT_RUN_URL`), без завершающего `/`. */
  url: string;
  token: string;
  /** Для тестов. */
  fetch?: typeof fetch;
}

/** Предел одного обращения к хосту: git у хоста ограничен десятью секундами, запас — на очередь. */
const REQUEST_TIMEOUT_MS = 60_000;

export const RUN_UNREACHABLE = 'Parley is not reachable.';
export const RUN_GONE = 'Parley is gone. End your turn now.';

interface ReplyBody { text?: unknown; error?: unknown; tools?: unknown }
type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: true };

const failure = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export function createAgentRunServer(options: AgentRunServerOptions): Server {
  const call = options.fetch ?? fetch;
  const post = (name: string, body: unknown): Promise<Response> =>
    call(`${options.url}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  const server = new Server({ name: AGENT_RUN_MCP_NAME, version: '0.0.0' }, { capabilities: { tools: {} } });
  // Подряд недоступный хост или 401: на втором процесс, переживший хост, получает приказ остановиться сам.
  let unreachable = 0;
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const response = await post('list', {});
      const body = (await response.json().catch(() => ({}))) as ReplyBody;
      if (!response.ok || !Array.isArray(body.tools)) return { tools: [] };
      const named = new Set(body.tools.filter((name): name is string => typeof name === 'string'));
      return { tools: AGENT_RUN_TOOLS.filter((tool) => named.has(tool.name)) };
    } catch {
      return { tools: [] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<ToolResult> => {
    const name = request.params.name;
    if (!AGENT_RUN_TOOL_NAMES.includes(name)) return failure(`unknown tool ${name}`);
    const gone = (): ToolResult => {
      unreachable += 1;
      return failure(unreachable >= 2 ? RUN_GONE : RUN_UNREACHABLE);
    };
    let response: Response;
    try {
      response = await post(name, request.params.arguments ?? {});
    } catch {
      // Текст ошибки сети в ответ не идёт: в нём может оказаться адрес и подробности запроса.
      return gone();
    }
    if (response.status === 401) return gone();
    unreachable = 0;
    const body = (await response.json().catch(() => ({}))) as ReplyBody;
    if (response.ok && typeof body.text === 'string') return { content: [{ type: 'text', text: body.text }] };
    return failure(typeof body.error === 'string' ? body.error : `Parley answered ${response.status}`);
  });
  return server;
}

/**
 * Сервер запуска по окружению процесса (`PARLEY_AGENT_RUN_URL`, `PARLEY_AGENT_RUN_TOKEN`); `undefined` — переменной
 * нет, процесс не в режиме запуска. Ветка `mcp/server.ts` ставится первой: до ветки помощника и ветки сессии.
 */
export function agentRunServerFromEnv(env: NodeJS.ProcessEnv): Server | undefined {
  const url = envValue(env, 'AGENT_RUN_URL');
  if (url === undefined) return undefined;
  return createAgentRunServer({ url, token: envValue(env, 'AGENT_RUN_TOKEN') ?? '' });
}

/**
 * Какой режим выбирает `mcp/server.ts` по окружению (кроме флага Kimi в argv). Запуск проверяется первым:
 * его переменные записаны в конфиг именно этого сервера для именно этого запуска и важнее унаследованных
 * от хоста переменных помощника или сессии.
 */
export function mcpModeFromEnv(env: NodeJS.ProcessEnv): 'run' | 'assistant' | 'session' {
  if (envValue(env, 'AGENT_RUN_URL') !== undefined) return 'run';
  if (envValue(env, 'ASSISTANT_URL') !== undefined) return 'assistant';
  return 'session';
}
