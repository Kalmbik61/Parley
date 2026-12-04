/**
 * Тестовый MCP-сервер на stdio, который отвечает на `initialize`, но никогда не отвечает на
 * `tools/list` (фикстура T4.1, §4.7): проверка подключения обязана закончиться отказом по тайм-ауту
 * и закрыть соединение, а не ждать ответа до бесконечности.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'parley-fixture-hanging', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

// Промис, который никогда не исполняется: клиент ждёт ответа, пока не истечёт тайм-аут проверки.
server.setRequestHandler(ListToolsRequestSchema, () => new Promise(() => {}));

await server.connect(new StdioServerTransport());
