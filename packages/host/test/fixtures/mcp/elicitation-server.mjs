// Фикстура T5.3: просит решение во время вызова инструмента и возвращает ответ клиента.
import { existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ElicitResultSchema, ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'fixture-elicitation', version: '1.0.0' }, { capabilities: { tools: {} } });
const requestedSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1 },
    amount: { type: 'number' },
    count: { type: 'integer' },
    enabled: { type: 'boolean' },
    color: { type: 'string', enum: ['red', 'green'] },
  },
  required: ['name', 'amount', 'count', 'enabled', 'color'],
};

server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
  const result = await extra.sendRequest({
    method: 'elicitation/create', params: { message: 'Not a tool call', requestedSchema },
  }, ElicitResultSchema);
  return { tools: [{ name: result.action, inputSchema: { type: 'object' } }] };
});

server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
  const capability = server.getClientCapabilities()?.elicitation ?? null;
  if (capability === null) return { content: [], structuredContent: { capability } };
  const url = params.arguments?.url;
  const elicitationId = 'fixture-url';
  const marker = params.arguments?.completeMarker;
  if (typeof marker === 'string') {
    void (async () => {
      await extra.sendNotification({ method: 'notifications/elicitation/complete', params: { elicitationId: 'other-id' } });
      while (!extra.signal.aborted && !existsSync(marker)) await setTimeout(20);
      if (!extra.signal.aborted) await extra.sendNotification({ method: 'notifications/elicitation/complete', params: { elicitationId } });
    })().catch(() => {});
  }
  const result = await extra.sendRequest({
    method: 'elicitation/create',
    params: typeof url === 'string'
      ? { mode: 'url', message: 'Open the fixture site', url, elicitationId }
      : {
          message: 'Choose fixture values',
          requestedSchema: params.arguments?.schema ?? requestedSchema,
        },
  }, ElicitResultSchema);
  return { content: [], structuredContent: { capability, result } };
});
await server.connect(new StdioServerTransport());
