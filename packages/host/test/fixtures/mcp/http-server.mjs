/**
 * Тестовый MCP-сервер на streamable HTTP (фикстура T2.1): `startHttpFixture()` поднимает слушателя
 * на 127.0.0.1 на свободном порту и возвращает url. Сервер без состояния (stateless), объявляет
 * tools и ресурсы. recorder `seen` — какие запросы реально дошли до сервера: тест проверяет,
 * что клиент не запрашивает необъявленный каталог и что заголовки записи доходят до сервера (§4.7).
 */
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

function createFixtureServer(seen) {
  const server = new Server(
    { name: 'parley-fixture-http', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } },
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
  server.setRequestHandler(ListResourcesRequestSchema, () => {
    seen.methods.push('resources/list');
    return { resources: [{ uri: 'fixture://note', name: 'Запись', mimeType: 'text/plain' }] };
  });
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    seen.methods.push(`tools/call:${request.params.name}`);
    return { content: [{ type: 'text', text: 'pong' }] };
  });
  return server;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw === '' ? undefined : JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/**
 * @returns {Promise<{url: string, seen: {methods: string[], headers: Record<string, string>|null}, close: () => Promise<void>}>}
 */
export async function startHttpFixture() {
  const seen = { methods: [], headers: null };
  const transports = new Set();

  async function handle(req, res) {
    if ((req.url ?? '').split('?')[0] !== '/mcp') {
      res.writeHead(404).end('not found');
      return;
    }
    if (req.method !== 'POST') {
      // Фикстура stateless: отдельного GET-потока и DELETE-сессии нет.
      res.writeHead(405).end('method not allowed');
      return;
    }
    seen.headers = req.headers;
    const body = await readBody(req);
    const server = createFixtureServer(seen);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    transports.add(transport);
    res.on('close', () => {
      transports.delete(transport);
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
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
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    async close() {
      for (const transport of transports) {
        await transport.close().catch(() => {});
      }
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}
