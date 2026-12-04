// Сервер проверяет объявление возможности и возвращает результат обратного запроса.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'parley-fixture-sampling', version: '1.0.0' },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const capability = server.getClientCapabilities()?.sampling;
  if (params.name === 'capability') {
    return { content: [], structuredContent: { declared: capability !== undefined, capability: capability ?? null } };
  }
  try {
    const result = await server.createMessage({
      messages: [
        { role: 'user', content: { type: 'text', text: 'fixture question' } },
        { role: 'assistant', content: { type: 'text', text: 'fixture prior reply' } },
      ],
      systemPrompt: 'fixture system instruction',
      maxTokens: 42,
      includeContext: 'allServers',
      modelPreferences: { hints: [{ name: 'haiku' }] },
    }, { signal });
    return { content: [], structuredContent: { result } };
  } catch (error) {
    return { content: [], isError: true, structuredContent: { error: error.message } };
  }
});
await server.connect(new StdioServerTransport());
