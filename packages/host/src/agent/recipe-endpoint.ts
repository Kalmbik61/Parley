import type { IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_LIMITS, type SessionRef } from '@parley/protocol';
import type { RecipeStarter } from '../recipes/start-recipe.js';

export const AGENT_RECIPES_PATH = '/agent/recipes';

/**
 * Канал агента к рецептам комнат: `{recipe, goal, title?, provider?}` заводит комнату рецепта. Вызывающего, работу и проект
 * хост берёт из токена; `key`, `brief` и `origin` с канала не принимаются.
 */
export function createRecipeEndpoint(options: {
  authenticate(req: IncomingMessage): SessionRef | undefined;
  starter: RecipeStarter;
}) {
  return {
    handle(req: IncomingMessage, res: ServerResponse): void {
      const refuse = (status: number): void => { res.writeHead(status, { Connection: 'close' }); res.end(); req.resume(); };
      const reply = (body: unknown): void => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body));
      };
      const ref = options.authenticate(req);
      if (ref === undefined) return refuse(401);
      if (Number(req.headers['content-length'] ?? 0) > AGENT_LIMITS.requestBytes) return refuse(413);
      const chunks: Buffer[] = [];
      let size = 0;
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        size += chunk.length;
        if (size > AGENT_LIMITS.requestBytes) { rejected = true; chunks.length = 0; refuse(413); return; }
        chunks.push(chunk);
      });
      req.on('error', () => { rejected = true; });
      req.on('end', () => {
        if (rejected) return;
        void (async () => {
          try {
            if (options.authenticate(req) === undefined) { refuse(401); return; }
            const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error('Expected start_recipe arguments.');
            const args = body as Record<string, unknown>;
            if (Object.keys(args).some(key => !['recipe', 'goal', 'title', 'provider'].includes(key))) throw new Error('Unknown start_recipe argument.');
            for (const key of ['recipe', 'goal']) if (typeof args[key] !== 'string' || !args[key].trim()) throw new Error(`${key} must be a nonempty string.`);
            for (const key of ['title', 'provider']) if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim())) throw new Error(`${key} must be a nonempty string.`);
            const result = await options.starter.start({
              projectPath: ref.projectPath, workId: ref.workId, recipeId: args['recipe'] as string, goal: args['goal'] as string,
              starter: { kind: 'session', sessionId: ref.sessionId },
              ...(args['title'] === undefined ? {} : { title: args['title'] as string }),
              ...(args['provider'] === undefined ? {} : { provider: args['provider'] as string }),
            });
            reply({ ok: true, result });
          } catch (error) {
            const data = error instanceof Error && 'data' in error && typeof error.data === 'object' && error.data !== null ? error.data as Record<string, unknown> : {};
            // Сообщение стартера уже начинается с «<код>: » — отдаём как есть.
            const code = typeof data['code'] === 'string' ? data['code'] : 'bad_request';
            reply({ ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
          }
        })();
      });
    },
  };
}
