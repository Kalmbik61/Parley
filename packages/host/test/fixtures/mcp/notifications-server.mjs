// Фикстура T2.4: живые уведомления MCP по stdio.
import { setImmediate } from 'node:timers';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const canSubscribe = !process.argv.includes('--no-subscribe');
const server = new Server(
  { name: 'parley-fixture-notifications', version: '1.0.0' },
  {
    capabilities: {
      logging: {},
      tools: { listChanged: true },
      resources: { listChanged: true, subscribe: canSubscribe },
      prompts: { listChanged: true },
    },
  },
);
const changed = new Set();
const subscriptions = new Set();
let mutateDuringList = false;
const changeNotifications = {
  tools: () => server.sendToolListChanged(),
  resources: () => server.sendResourceListChanged(),
  prompts: () => server.sendPromptListChanged(),
};

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools = ['fixture', ...(changed.has('tools') ? ['new-tool'] : [])].map((name) => ({
    name, inputSchema: { type: 'object' },
  }));
  if (mutateDuringList) {
    mutateDuringList = false;
    changed.add('tools');
    await server.sendToolListChanged();
  }
  return { tools };
});
server.setRequestHandler(ListResourcesRequestSchema, () => ({
  resources: changed.has('resources') ? [{ uri: 'fixture://new', name: 'new-resource' }] : [],
}));
server.setRequestHandler(ListPromptsRequestSchema, () => ({
  prompts: changed.has('prompts') ? [{ name: 'new-prompt' }] : [],
}));

server.setRequestHandler(SubscribeRequestSchema, async ({ params: { uri } }) => {
  if (!canSubscribe || subscriptions.has(uri)) {
    throw new Error('Лишняя подписка');
  }
  subscriptions.add(uri);
  // Обновление может прийти раньше подтверждения подписки.
  await server.sendResourceUpdated({ uri });
  return {};
});
server.setRequestHandler(UnsubscribeRequestSchema, ({ params: { uri } }) => {
  if (!subscriptions.delete(uri)) {
    throw new Error('Лишняя отписка');
  }
  return {};
});

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const args = params.arguments ?? {};
  switch (args.action) {
    case 'mutate':
      changed.add(args.catalog);
      break;
    case 'mutate-during-list':
      mutateDuringList = true;
      break;
    case 'notify':
      await changeNotifications[args.catalog]();
      break;
    case 'log':
      await server.sendLoggingMessage({
        level: 'warning',
        logger: 'fixture-logger-secret',
        data: { nested: ['fixture-data-secret'] },
      });
      break;
    case 'progress': {
      const progressToken = params._meta?.progressToken;
      if (progressToken === undefined) throw new Error('Нет progressToken');
      // Отправляем прогресс и итоговый ответ вместе, как при склейке строк в pipe.
      process.stdout.cork();
      try {
        await server.notification({
          method: 'notifications/progress',
          params: { progressToken, progress: args.progress },
        });
        await server.notification({
          method: 'notifications/progress',
          params: { progressToken, progress: args.progress + 1, total: 10, message: 'готово' },
        });
      } finally {
        setImmediate(() => process.stdout.uncork());
      }
      break;
    }
    case 'update':
      // Нарочно шлём и для URI без подписки.
      await server.sendResourceUpdated({ uri: args.uri });
      return { content: [], structuredContent: { subscriptions: [...subscriptions] } };
    default:
      throw new Error('Неизвестное действие');
  }
  return { content: [] };
});

await server.connect(new StdioServerTransport());
