/**
 * Тестовый MCP-сервер на stdio для проверки Ф4 (секреты не попадают в текст ошибок): печатает в stderr
 * значение своей переменной окружения и выходит. Первый аргумент — имя переменной, второй — режим:
 * - `early` — печатает и выходит до `initialize` (сбой подключения);
 * - `late` — отвечает на `initialize`, а вызов инструмента `leak` печатает значение и выходит
 *   без ответа (падение живого соединения).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const [name = 'LEAK_SECRET', mode = 'early'] = process.argv.slice(2);
const secret = process.env[name] ?? '';

if (mode === 'early') {
  process.stderr.write(`line 1\nstartup failed, token=${secret}\n`, () => process.exit(1));
} else {
  const server = new Server(
    { name: 'parley-fixture-leaky', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'leak', description: 'Печатает секрет в stderr и выходит', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, () => {
    process.stderr.write(`crashed, token=${secret}\n`, () => process.exit(1));
    return new Promise(() => {});
  });
  await server.connect(new StdioServerTransport());
  process.stdin.on('end', () => process.exit(0));
}
