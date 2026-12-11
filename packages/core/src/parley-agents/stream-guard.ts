/**
 * Сторож потока автономного запуска (план агентов, задача 2.5). Запуск стартует без встроенных инструментов;
 * сторож читает сырые строки вывода CLI и поднимает тревогу, если на витрине, в вызове или у субагента
 * появляется чужой инструмент. Он обнаруживает, а не предотвращает: исполнение закрывает шаблон запуска
 * (`--tools ""`), а убить процесс по тревоге должен исполнитель запуска. Чистые функции над одной строкой:
 * без состояния и ввода-вывода.
 *
 * Правила Claude проверяются синтетическими примерами (`stream-guard.test.ts`); основания — в аудите этапа 0
 * (`docs/audits/2026-12-07/agent-run-confinement.md`). Свой инструмент узнаётся только по началу имени:
 * списки известных имён не годятся (на витрине субагент назван `Task`, в вызове — `Agent`).
 */

import type { AgentRunFamily } from '../providers.js';
import { AGENT_RUN_MCP_NAME } from './run-tools.js';

export type StreamAlarm = { kind: 'foreign-tool' | 'unknown-event'; name: string };

export interface RunUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

/** Имя, под которым в тревоге выступает чужой инструмент без читаемого имени (нет поля, пусто, не строка). */
const UNNAMED = '(unnamed)';
/** Имя тревоги для событий субагента. */
const SUBAGENT = 'subagent';
const OWN_PREFIX = `mcp__${AGENT_RUN_MCP_NAME}__`;

type Json = Record<string, unknown>;

interface FamilyRules {
  alarm(line: string): StreamAlarm | null;
  start(line: string): boolean;
  usage(line: string): RunUsage | null;
  turnLimit(line: string): boolean;
}

function asObject(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

/** Строка потока как объект; не JSON и не объект — null, исключения наружу не выходят. */
function parseLine(line: string): Json | null {
  try {
    return asObject(JSON.parse(line));
  } catch {
    return null;
  }
}

function foreign(name: string): StreamAlarm {
  return { kind: 'foreign-tool', name };
}

/** Тревога на имя инструмента: свой — null; чужое, пустое, отсутствующее или не строка — тревога. */
function nameAlarm(name: unknown): StreamAlarm | null {
  if (typeof name !== 'string' || name === '') return foreign(UNNAMED);
  return name.startsWith(OWN_PREFIX) ? null : foreign(name);
}

/** Блок вызова инструмента: тип оканчивается на `tool_use` (`tool_use`, `server_tool_use`, …). */
function toolUseBlockAlarm(block: unknown): StreamAlarm | null {
  const b = asObject(block);
  if (b === null || typeof b.type !== 'string' || !b.type.endsWith('tool_use')) return null;
  return nameAlarm(b.name);
}

/** Витрина стартового события: каждое имя должно быть строкой со своим началом. */
function toolListAlarm(tools: unknown[]): StreamAlarm | null {
  for (const tool of tools) {
    const alarm = nameAlarm(tool);
    if (alarm !== null) return alarm;
  }
  return null;
}

/**
 * Серверы MCP стартового события: запущен чужой сервер — на машине стартовала чужая команда, даже если ни один его
 * инструмент не виден. Статус нашего сервера не тревога: медленный старт не должен убивать запуск.
 */
function serverListAlarm(servers: unknown[]): StreamAlarm | null {
  for (const server of servers) {
    const name = asObject(server)?.name;
    if (typeof name !== 'string') return foreign('mcp-server');
    if (name !== AGENT_RUN_MCP_NAME) return foreign(`mcp-server:${name}`);
  }
  return null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const CLAUDE: FamilyRules = {
  alarm(line) {
    const event = parseLine(line);
    if (event === null) return null;

    if (event.type === 'system') {
      if (event.subtype === 'init') {
        // `tools` есть, но не список — витрину не прочесть, это тревога, а не тишина
        if ('tools' in event) {
          const alarm = Array.isArray(event.tools) ? toolListAlarm(event.tools) : foreign(UNNAMED);
          if (alarm !== null) return alarm;
        }
        return Array.isArray(event.mcp_servers) ? serverListAlarm(event.mcp_servers) : null;
      }
      if (typeof event.subtype === 'string' && event.subtype.startsWith('task_')) return foreign(SUBAGENT);
      // событие хука до или после старта: в допущенном запуске настройки закрыты, значит чужая команда уже исполнялась
      if (typeof event.subtype === 'string' && event.subtype.startsWith('hook_')) {
        return foreign(typeof event.hook_name === 'string' && event.hook_name !== '' ? `hook:${event.hook_name}` : 'hook');
      }
      return null;
    }

    if ((event.type === 'assistant' || event.type === 'user') && event.parent_tool_use_id != null && event.parent_tool_use_id !== '') {
      return foreign(SUBAGENT);
    }

    if (event.type === 'stream_event') {
      const inner = asObject(event.event);
      if (inner === null || inner.type !== 'content_block_start') return null;
      return toolUseBlockAlarm(inner.content_block);
    }

    if (event.type === 'assistant') {
      const content = asObject(event.message)?.content;
      if (!Array.isArray(content)) return null;
      for (const block of content) {
        const alarm = toolUseBlockAlarm(block);
        if (alarm !== null) return alarm;
      }
    }
    return null;
  },

  start(line) {
    const event = parseLine(line);
    // стартовое событие без списка `tools` стартом не считается: исполнитель, ждущий витрину, остановит запуск
    return event !== null && event.type === 'system' && event.subtype === 'init' && Array.isArray(event.tools);
  },

  usage(line) {
    const event = parseLine(line);
    if (event === null || event.type !== 'result') return null;
    const usage = asObject(event.usage);
    const result: RunUsage = {
      inputTokens: finiteNumber(usage?.input_tokens),
      outputTokens: finiteNumber(usage?.output_tokens),
      costUsd: finiteNumber(event.total_cost_usd),
    };
    return result.inputTokens === null && result.outputTokens === null && result.costUsd === null ? null : result;
  },

  turnLimit(line) {
    const event = parseLine(line);
    return event !== null && event.type === 'result' && event.subtype === 'error_max_turns';
  },
};

/** Правила по семействам: сейчас допущено одно (Claude); Codex добавится вместе с допуском. */
const RULES: Readonly<Record<AgentRunFamily, FamilyRules>> = { claude: CLAUDE };

/** Тревога по сырой строке потока CLI или null. Не JSON и непонятная строка — null. */
export function streamAlarm(family: AgentRunFamily, line: string): StreamAlarm | null {
  return RULES[family].alarm(line);
}

/** Строка — стартовое событие потока (витрина инструментов). Исполнитель запуска требует его до первого слова модели. */
export function streamStart(family: AgentRunFamily, line: string): boolean {
  return RULES[family].start(line);
}

/** Расход из завершающего события потока, если CLI его отдал; поля, которых нет, — null. */
export function runUsage(family: AgentRunFamily, line: string): RunUsage | null {
  return RULES[family].usage(line);
}

/** Запуск остановлен пределом ходов CLI (`result` с `subtype: "error_max_turns"`). */
export function turnLimitHit(family: AgentRunFamily, line: string): boolean {
  return RULES[family].turnLimit(line);
}
