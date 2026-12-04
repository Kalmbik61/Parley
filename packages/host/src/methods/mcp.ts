/**
 * Методы реестра MCP: `mcp.discover` (T3.7), `mcp.probe` и `mcp.import` (план 2026-12-04, §4.6, §4.7,
 * задача T4.1), `mcp.move` и `mcp.return` (T4.2).
 *
 * `mcp.discover` только читает: конфиги провайдеров и `~/.parley/mcp/registry.json` открываются на
 * чтение, ни один файл не меняется. Значений `env` и `headers` в его ответе нет — читатели отдают
 * имена ключей (§4.6), и здесь они тоже не читаются.
 *
 * `mcp.probe` подключается к черновику или записи реестра и отключается (§4.7): раскрывает ссылки
 * `{ secret }` на хосте и наружу отдаёт только числа каталогов, сообщение отказа и stderr сервера.
 * `mcp.import` копирует одну запись конфига провайдера в реестр (§4.6): значения уходят в секреты, а
 * в ответ — id записи и итог проверки. Дом и окружение подменяются тестом; настоящий `~` не читается.
 */

import { homedir } from 'node:os';
import path from 'node:path';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { McpServerRecord } from '@parley/core';
import { discoverAll } from '../mcp-discovery/index.js';
import { McpImportError, importServer, type ImportServerOptions } from '../mcp-discovery/import.js';
import { moveServer, returnServer } from '../mcp-discovery/move.js';
import type { McpImportParams } from '@parley/protocol';
import { probeRecord, recordFromDraft } from '../mcp-broker/probe.js';
import type { McpConnectionValues } from '../mcp-broker/connection.js';
import type { Handler } from '../context.js';
import { hostText } from '../host-text.js';
import { HostError } from '../errors.js';

export interface McpMethodDeps {
  /** Дом, чьи конфиги провайдеров читаются; в хосте — `homedir()`, тест подменяет временной папкой. */
  userHome?: () => string;
  /** Окружение для путей вида `$CODEX_HOME`, `$QWEN_HOME` и для подстановки `${VAR}`; по умолчанию — процесса. */
  env?: NodeJS.ProcessEnv;
  /** Тайм-аут проверки подключения (§4.7); по умолчанию `MCP_PROBE_TIMEOUT_MS`. Тест укорачивает его. */
  probeTimeoutMs?: number;
  /**
   * OAuth-провайдер хоста (сервис T4.3) для записей с `auth: 'oauth'`. Без него проверка такого
   * сервера отвечает `auth-required`: вход человек делает в Настройках → MCP (§4.5).
   */
  authProvider?: (record: McpServerRecord) => OAuthClientProvider;
}

export interface McpHandlers {
  mcpDiscover: Handler<'mcp.discover'>;
  mcpProbe: Handler<'mcp.probe'>;
  mcpImport: Handler<'mcp.import'>;
  mcpMove: Handler<'mcp.move'>;
  mcpReturn: Handler<'mcp.return'>;
}

export function createMcpHandlers(deps: McpMethodDeps = {}): McpHandlers {
  const userHome = (): string => (deps.userHome ?? homedir)();
  const probeTimeoutMs = (): Record<string, never> | { timeoutMs: number } =>
    deps.probeTimeoutMs === undefined ? {} : { timeoutMs: deps.probeTimeoutMs };

  const importOptions = (params: McpImportParams): ImportServerOptions => ({
    source: params.source,
    ...(params.id === undefined ? {} : { id: params.id }),
    ...(params.title === undefined ? {} : { title: params.title }),
    userHome: userHome(),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: deps.probeTimeoutMs }),
  });

  return {
    mcpDiscover: async (params) => {
      // Папка проекта принимается только абсолютной — то же правило, что у `capabilities.get`.
      if (params.project !== undefined && !path.isAbsolute(params.project))
        throw new HostError('bad_request', hostText('projectPathMustBeAbsolute'));
      return discoverAll({
        userHome: userHome(),
        ...(params.project === undefined ? {} : { project: params.project }),
        ...(deps.env === undefined ? {} : { env: deps.env }),
      });
    },

    mcpProbe: async (params) => {
      const record = recordFromDraft(params.record, userHome());
      const values: McpConnectionValues = {};
      // Для OAuth-записи токен берётся из секретов хоста; без сервиса входа проверка отвечает, что нужен вход.
      if (record.auth === 'oauth' && deps.authProvider !== undefined)
        values.authProvider = deps.authProvider(record);
      return probeRecord(record, { ...probeTimeoutMs(), values });
    },

    mcpImport: async (params) => {
      try {
        return await importServer(importOptions(params));
      } catch (error) {
        // Отказ переноса — ошибка запроса с именем переменной или команды; значений секретов в нём нет.
        if (error instanceof McpImportError) throw new HostError(error.code, error.message, error.data);
        throw error;
      }
    },

    mcpMove: (params) => moveServer(importOptions(params)),
    mcpReturn: (params) => returnServer(params),
  };
}
