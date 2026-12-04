/**
 * Метод `mcp.discover`: сводка MCP-серверов, найденных у провайдеров (план 2026-12-04, §4.6, T3.7).
 *
 * Метод только читает: конфиги провайдеров и `~/.parley/mcp/registry.json` открываются на чтение, ни
 * один файл не меняется. Значений `env` и `headers` в ответе нет — читатели отдают имена ключей
 * (§4.6), и здесь они тоже не читаются.
 */

import { homedir } from 'node:os';
import path from 'node:path';
import { discoverAll } from '../mcp-discovery/index.js';
import type { Handler } from '../context.js';
import { hostText } from '../host-text.js';
import { HostError } from '../errors.js';

export interface McpMethodDeps {
  /** Дом, чьи конфиги провайдеров читаются; в хосте — `homedir()`, тест подменяет временной папкой. */
  userHome?: () => string;
  /** Окружение для путей вида `$CODEX_HOME`, `$QWEN_HOME`; по умолчанию окружение процесса. */
  env?: NodeJS.ProcessEnv;
}

export interface McpHandlers {
  mcpDiscover: Handler<'mcp.discover'>;
}

export function createMcpHandlers(deps: McpMethodDeps = {}): McpHandlers {
  return {
    mcpDiscover: async (params) => {
      // Папка проекта принимается только абсолютной — то же правило, что у `capabilities.get`.
      if (params.project !== undefined && !path.isAbsolute(params.project))
        throw new HostError('bad_request', hostText('projectPathMustBeAbsolute'));
      return discoverAll({
        userHome: (deps.userHome ?? homedir)(),
        ...(params.project === undefined ? {} : { project: params.project }),
        ...(deps.env === undefined ? {} : { env: deps.env }),
      });
    },
  };
}
