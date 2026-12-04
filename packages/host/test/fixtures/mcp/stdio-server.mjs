/**
 * Тестовый MCP-сервер на stdio (фикстура T2.1): один инструмент `probe`, который возвращает cwd
 * и всё окружение процесса. Тест по результату probe проверяет, что процесс запущен с заданным
 * `cwd` и не видит переменных окружения хоста сверх разрешённых (§4.3).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'parley-fixture-stdio', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: 'probe',
      description: 'Возвращает cwd и env процесса',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, (request) => {
  if (request.params.name !== 'probe') {
    throw new Error(`Неизвестный инструмент: ${request.params.name}`);
  }
  return {
    content: [{ type: 'text', text: JSON.stringify({ cwd: process.cwd(), env: process.env }) }],
  };
});

await server.connect(new StdioServerTransport());
