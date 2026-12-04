/**
 * Тестовый MCP-сервер на stdio (фикстура T2.1): один инструмент `probe`, который возвращает
 * cwd, всё окружение процесса и его pid. Тест по результату probe проверяет, что процесс
 * запущен с заданным `cwd` и не видит переменных окружения хоста сверх разрешённых (§4.3),
 * а пул (T2.2) по pid различает процессы одного ключа.
 *
 * Аргумент `exit` (добавлен в T2.2): пишет маркер в stderr и завершает процесс с заданным
 * кодом, не отвечая на запрос — имитация падения сервера для проверки обработки пулом (§4.3).
 * Отдельного инструмента нет, чтобы список инструментов фикстуры остался прежним (T2.1).
 *
 * Аргумент `noise` (добавлен в T2.2 по ревью s-760): печатает свои строки в stdout перед
 * ответом. Это шум вроде лога сервера — не JSON-RPC: транспорт вызывает `onerror` и читает
 * дальше, живой сервер помечать crashed нельзя.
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
      description: 'Возвращает cwd, env и pid процесса; аргумент exit завершает процесс',
      inputSchema: {
        type: 'object',
        properties: {
          exit: { type: 'integer', description: 'код, с которым процесс завершится' },
          tail: { type: 'string', description: 'маркер, записанный в stderr перед выходом' },
          noise: {
            type: 'string',
            description: 'строки не-JSON, записанные в stdout перед ответом',
          },
        },
        additionalProperties: false,
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, (request) => {
  if (request.params.name !== 'probe') {
    throw new Error(`Неизвестный инструмент: ${request.params.name}`);
  }
  const args = request.params.arguments ?? {};
  if (typeof args.noise === 'string') {
    // Шум в протокольном канале до ответа: клиент обязан его пережить (строку ниже не
    // разобрать как JSON-RPC, транспорт зовёт onerror и читает дальше).
    for (const line of args.noise.split('\n')) {
      if (line !== '') {
        process.stdout.write(`${line}\n`);
      }
    }
  }
  if (Number.isInteger(args.exit)) {
    // Маркер уходит в stderr (пул кладёт его хвост в сообщение об ошибке), процесс завершается
    // без ответа клиенту: это падение соединения, а не завершённый вызов.
    const tail = typeof args.tail === 'string' ? args.tail : `fixture exit ${args.exit}`;
    process.stderr.write(`${tail}\n`);
    process.exit(args.exit);
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ cwd: process.cwd(), env: process.env, pid: process.pid }),
      },
    ],
  };
});

await server.connect(new StdioServerTransport());

// Клиент закрыл pipe stdin (пул закрыл соединение): уходим сразу, не дожидаясь остатка событий.
// Пул (T2.2) проверяет, что после события закрытия процесса больше нет.
process.stdin.on('end', () => {
  process.exit(0);
});
