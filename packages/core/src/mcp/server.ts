#!/usr/bin/env node
// MCP-сервер координации: один процесс на сессию, транспорт stdio.
// В stdout идёт ТОЛЬКО протокол JSON-RPC, диагностика — в stderr.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { envValue } from '../names.js';
import { agentRunServerFromEnv, mcpModeFromEnv } from '../parley-agents/run-server.js';
import { createAssistantServer } from './assistant.js';
import { createKimiNativeMcp, KIMI_MCP_SERVER_FLAG } from './kimi-native.js';
import { createSessionServer } from './session-server.js';

async function main(): Promise<number> {
  let server;
  try {
    // Порядок веток: запуск, помощник, сессия. Переменные запуска записаны в конфиг этого сервера для этого запуска,
    // поэтому они важнее унаследованных от хоста (в том числе под старым префиксом HARNAS_).
    const mode = process.argv[2] === KIMI_MCP_SERVER_FLAG ? 'kimi' : mcpModeFromEnv(process.env);
    const runServer = mode === 'run' ? agentRunServerFromEnv(process.env) : undefined;
    const assistantUrl = envValue(process.env, 'ASSISTANT_URL');
    if (mode === 'kimi') {
      server = createKimiNativeMcp(process.env);
    } else if (runServer !== undefined) {
      // Режим автономного запуска агента (план агентов, 2.1): шесть инструментов запуска, всё исполняет хост.
      server = runServer;
    } else if (mode === 'assistant' && assistantUrl !== undefined) {
      // Режим помощника (спека 2026-10-14, 7.1): своя пара инструментов, карта работ не нужна.
      server = createAssistantServer({ url: assistantUrl, token: envValue(process.env, 'ASSISTANT_TOKEN') ?? '', ...(envValue(process.env, 'ASSISTANT_MODE') === 'auto' ? { mode: 'auto' as const } : {}) });
    } else {
      // Сессия: под общей песочницей — только канал к хосту (`session-server.ts`).
      server = await createSessionServer(process.env);
    }
  } catch (error) {
    process.stderr.write(`parley-mcp: ${(error as Error).message}\n`);
    return 1;
  }
  await server.connect(new StdioServerTransport());
  return 0;
}

const code = await main();
if (code !== 0) process.exit(code);
