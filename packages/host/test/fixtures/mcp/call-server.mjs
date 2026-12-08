/**
 * Тестовый MCP-сервер на stdio (фикстура T2.3): проверяет ограничения ответа (§4.4) и отмену
 * (§4.3) вызовов `call.ts`. В отличие от `stdio-server.mjs`, чей список инструментов заморожен
 * тестами T2.1/T2.2, здесь объявлены tools, resources и prompts целиком.
 *
 * Инструменты:
 *   `big_text` {bytes, parts} — текст длиной `bytes` байт, разложенный по `parts` блокам;
 *   `blob`     {bytes, mime}  — блок image/audio с base64-телом ровно `bytes` байт;
 *   `slow`     {ms, marker}   — отвечает через `ms`; по `notifications/cancelled` для этого
 *                                запроса фикстура пишет в `marker` JSON `{requestId, reason}` —
 *                                так тест видит, что отмена дошла до сервера;
 *   `boom`     {code, tail}   — пишет `tail` в stderr и завершает процесс: имитация падения.
 *
 * Ресурсы: `fixture://note` (короткий текст), `fixture://big` (100 КБ текста),
 * `fixture://image` (3 МБ blob). Промпт `note`: аргумент `chars` делает первое сообщение
 * длинным, второе остаётся коротким — так видно суммарный бюджет текста на вызов.
 */
import { Buffer } from 'node:buffer';
import { writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

// Тест процессов: путь файла, куда сервер пишет свой pid, чтобы проверить, что хост его закрыл.
if (process.env.FIXTURE_PID_FILE) writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid));

/** Запросы `tools/call`, для которых клиент присылал отмену: requestId -> путь файла-маркера. */
const cancelMarkers = new Map();

const server = new Server(
  { name: 'parley-fixture-call', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {}, prompts: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: 'big_text',
      annotations: { readOnlyHint: true },
      description: 'Возвращает `bytes` байт текста в `parts` блоках',
      inputSchema: {
        type: 'object',
        properties: {
          bytes: { type: 'integer' },
          parts: { type: 'integer' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'blob',
      description: 'Возвращает image/audio-блок с `bytes` декодированных байт',
      inputSchema: {
        type: 'object',
        properties: {
          bytes: { type: 'integer' },
          mime: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'slow',
      description: 'Отвечает через `ms`; `marker` — файл для notifications/cancelled',
      inputSchema: {
        type: 'object',
        properties: {
          ms: { type: 'integer' },
          marker: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'boom',
      description: 'Печатает tail в stderr и завершает процесс с кодом code',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'integer' },
          tail: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'embed',
      description: 'Возвращает resource-блоки: текст `chars` и blob `blobBytes`',
      inputSchema: {
        type: 'object',
        properties: {
          chars: { type: 'integer' },
          blobBytes: { type: 'integer' },
        },
        additionalProperties: false,
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = request.params.arguments ?? {};
  const name = request.params.name;
  if (name === 'big_text') {
    const whole = 'x'.repeat(Math.max(0, Number(args.bytes ?? 0)));
    const parts = Math.max(1, Number(args.parts ?? 1));
    const size = Math.max(1, Math.ceil(whole.length / parts));
    const content = [];
    for (let start = 0; start < whole.length; start += size) {
      content.push({ type: 'text', text: whole.slice(start, start + size) });
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: '' });
    }
    return { content };
  }
  if (name === 'blob') {
    const mimeType = typeof args.mime === 'string' ? args.mime : 'image/png';
    const data = Buffer.alloc(Math.max(0, Number(args.bytes ?? 0)), 0x5a).toString('base64');
    return {
      content: [{ type: mimeType.startsWith('audio/') ? 'audio' : 'image', data, mimeType }],
    };
  }
  if (name === 'slow') {
    const progressToken = request.params._meta?.progressToken;
    if (progressToken !== undefined && args.apiKey !== undefined) {
      await server.notification({
        method: 'notifications/progress',
        params: {
          progressToken, progress: 2, total: 5,
          message: `Обработка ${process.env.FIXTURE_PROGRESS_SECRET} ${args.apiKey}`,
        },
      });
    }
    // Долгий ответ: клиент успевает прислать отмену, а SDK не отправит ответ по неё.
    // Файл-маркер по `notifications/cancelled` пишет обёртка транспорта — в валидированном
    // запросе `id` уже нет.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(args.ms ?? 0))));
    return { content: [{ type: 'text', text: 'done' }] };
  }
  if (name === 'boom') {
    process.stderr.write(`${typeof args.tail === 'string' ? args.tail : 'boom'}\n`);
    process.exit(Number(args.code ?? 1));
  }
  if (name === 'embed') {
    // Вложенные ресурсы: текст делит бюджет с обычными блоками, blob — под лимит media.
    return {
      content: [
        { type: 'text', text: 'шапка' },
        {
          type: 'resource',
          resource: {
            uri: 'fixture://embedded',
            mimeType: 'text/plain',
            text: 'q'.repeat(Math.max(0, Number(args.chars ?? 0))),
          },
        },
        {
          type: 'resource',
          resource: {
            uri: 'fixture://embedded-image',
            mimeType: 'image/png',
            blob: Buffer.alloc(Math.max(0, Number(args.blobBytes ?? 0)), 0x5a).toString('base64'),
          },
        },
      ],
    };
  }
  throw new Error(`Неизвестный инструмент: ${name}`);
});

server.setRequestHandler(ListResourcesRequestSchema, () => ({
  resources: [
    { uri: 'fixture://note', name: 'Запись', mimeType: 'text/plain' },
    { uri: 'fixture://big', name: 'Большая запись', mimeType: 'text/plain' },
    { uri: 'fixture://image', name: 'Большая картинка', mimeType: 'image/png' },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, (request) => {
  const uri = request.params.uri;
  if (uri === 'fixture://note') {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'короткий ресурс' }] };
  }
  if (uri === 'fixture://big') {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'y'.repeat(100 * 1024) }] };
  }
  if (uri === 'fixture://image') {
    return {
      contents: [
        {
          uri,
          mimeType: 'image/png',
          blob: Buffer.alloc(3 * 1024 * 1024, 0x5a).toString('base64'),
        },
      ],
    };
  }
  throw new Error(`Неизвестный ресурс: ${uri}`);
});

server.setRequestHandler(ListPromptsRequestSchema, () => ({
  prompts: [
    {
      name: 'note',
      description: 'Запись',
      arguments: [
        { name: 'text', description: 'Текст сообщения', required: true },
        { name: 'chars', description: 'Заменить текст на N символов', required: false },
      ],
    },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, (request) => {
  const args = request.params.arguments ?? {};
  const chars = Math.max(0, Number(args.chars ?? 0));
  const first = chars > 0 ? 'z'.repeat(chars) : String(args.text ?? 'Привет');
  return {
    description: 'Промпт фикстуры',
    messages: [
      { role: 'user', content: { type: 'text', text: first } },
      { role: 'assistant', content: { type: 'text', text: 'Короткий ответ' } },
    ],
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);

// notifications/cancelled читается прямо из канала: внутренний обработчик SDK перебивать нельзя
// (он прерывает сигнал обработчика запроса), а тесту нужен сырой запрос с его requestId. Там же
// запоминаем маркер: в объекте запроса, который отдаётся обработчику, `id` вырезан схемой.
const upstream = transport.onmessage;
transport.onmessage = (message, extra) => {
  if (message?.method === 'tools/call') {
    const marker = message.params?.arguments?.marker;
    if (typeof marker === 'string' && message.id !== undefined) {
      cancelMarkers.set(message.id, marker);
    }
  }
  if (message?.method === 'notifications/cancelled') {
    const requestId = message.params?.requestId;
    const marker = requestId === undefined ? undefined : cancelMarkers.get(requestId);
    if (typeof marker === 'string') {
      cancelMarkers.delete(requestId);
      try {
        writeFileSync(
          marker,
          JSON.stringify({ requestId, reason: String(message.params?.reason ?? '') }),
        );
      } catch {
        // Каталог теста мог уже удалиться: отсутствие маркера тест увидит сам.
      }
    }
  }
  upstream?.(message, extra);
};

// Клиент закрыл pipe stdin — уходим сразу, как в остальных фикстурах.
process.stdin.on('end', () => {
  process.exit(0);
});
