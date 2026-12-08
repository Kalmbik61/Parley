#!/usr/bin/env node
// MCP-сервер координации: один процесс на сессию, транспорт stdio.
// В stdout идёт ТОЛЬКО протокол JSON-RPC, диагностика — в stderr.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from '../config.js';
import { envValue } from '../names.js';
import { agentRunServerFromEnv, mcpModeFromEnv } from '../parley-agents/run-server.js';
import { createAssistantServer } from './assistant.js';
import { contextFromEnv } from './context.js';
import { createKimiNativeMcp, KIMI_MCP_SERVER_FLAG } from './kimi-native.js';
import { createRemoteToolRunner, launchOf } from './remote-tools.js';
import { createParleyServer, createToolRunner } from './tools.js';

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
      // Потолок писем живёт в настройках, а не в окружении: сервер читает их сам
      // при старте, на время жизни процесса значение не меняется (4.7).
      const { config } = await loadConfig();
      const context = {
        ...contextFromEnv(),
        messageRate: config.messageRate,
        resumeRate: config.resumeRate,
        worktreeRoot: config.worktreeRoot,
      };
      // Сессия запущена хостом (есть канал агента и id): инструменты исполняет он, и этот процесс карту не открывает
      // (спека хранилища 6.3). Без канала или сессии (старая, запущенная человеком или не Parley) — прежний путь,
      // прямое чтение карты (6.5). Хост прежней сборки отвечает на `/agent/tools` 404 (сразу после обновления он ещё
      // старый, а этот сервер уже новый): тогда удалённый исполнитель до конца процесса отдаёт всё запасному — тому же
      // местному исполнителю, что у сессии без канала, — вместо отказа каждому инструменту до перезапуска хоста (6.5).
      server =
        context.agent !== undefined && context.sessionId !== null
          ? createParleyServer(context, createRemoteToolRunner(context.agent, launchOf(context), { fallback: createToolRunner(context) }))
          : createParleyServer(context);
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
