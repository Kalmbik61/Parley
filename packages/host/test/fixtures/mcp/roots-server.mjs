// Фикстура T5.1: запрашивает корни и перечитывает их при уведомлении клиента.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'parley-fixture-roots', version: '1.0.0' },
  { capabilities: { tools: {} } },
);
let changes = 0;
let latestChange = null;
server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
  changes += 1;
  latestChange = server.listRoots().then(({ roots }) => roots);
  return latestChange.then(() => {});
});
server.setRequestHandler(CallToolRequestSchema, async () => {
  const capability = server.getClientCapabilities()?.roots ?? null;
  return {
    content: [],
    structuredContent: {
      capability,
      roots: capability === null ? null : (await server.listRoots()).roots,
      changes,
      changedRoots: await latestChange,
    },
  };
});

await server.connect(new StdioServerTransport());
