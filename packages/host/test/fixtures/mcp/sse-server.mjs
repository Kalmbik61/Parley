/**
 * Тестовый MCP-сервер на SSE (фикстура T2.1): `startSseFixture()` поднимает слушателя на
 * 127.0.0.1 на свободном порту. SSE помечен в SDK как устаревший, но в реестре это отдельный
 * вид транспорта (§4.1), поэтому фикстура своя. Объявляет tools и промпты; recorder `seen` —
 * какие запросы дошли до сервера (§4.7).
 */
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

function createFixtureServer(seen) {
  const server = new Server(
    { name: 'parley-fixture-sse', version: '1.0.0' },
    { capabilities: { tools: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => {
    seen.methods.push('tools/list');
    return {
      tools: [
        {
          name: 'ping',
          description: 'Возвращает pong',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
  });
  server.setRequestHandler(ListPromptsRequestSchema, () => {
    seen.methods.push('prompts/list');
    return { prompts: [{ name: 'note', description: 'Запись' }] };
  });
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    seen.methods.push(`tools/call:${request.params.name}`);
    return { content: [{ type: 'text', text: 'pong' }] };
  });
  return server;
}

/**
 * @returns {Promise<{url: string, seen: {methods: string[], headers: Record<string, string>|null}, close: () => Promise<void>}>}
 */
export async function startSseFixture() {
  const seen = { methods: [], headers: null };
  const sessions = new Map(); // sessionId -> { transport, server } — одна сессия на GET /sse

  async function handle(req, res) {
    const [pathname, query = ''] = (req.url ?? '').split('?');
    seen.headers = req.headers;
    if (req.method === 'GET' && pathname === '/sse') {
      const server = createFixtureServer(seen);
      const transport = new SSEServerTransport('/messages', res);
      sessions.set(transport.sessionId, { transport, server });
      res.on('close', () => {
        sessions.delete(transport.sessionId);
        void server.close();
      });
      // connect() вызывает transport.start(): открывается поток SSE и уходит событие endpoint.
      await server.connect(transport);
      return;
    }
    if (req.method === 'POST' && pathname === '/messages') {
      const match = query.match(/(?:^|&)sessionId=([^&]*)/);
      const sessionId = match === null ? null : decodeURIComponent(match[1]);
      const entry = sessionId === null ? undefined : sessions.get(sessionId);
      if (entry === undefined) {
        res.writeHead(404).end('no session');
        return;
      }
      await entry.transport.handlePostMessage(req, res);
      return;
    }
    res.writeHead(404).end('not found');
  }

  const httpServer = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500).end(String(error));
      }
    });
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  return {
    url: `http://127.0.0.1:${port}/sse`,
    seen,
    async close() {
      for (const { transport, server } of sessions.values()) {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
      sessions.clear();
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}
