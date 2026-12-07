import { createServer, request, type Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_LIMITS } from '@parley/protocol';
import { HostError } from '../errors.js';
import type { StartRecipeResult } from '../recipes/start-recipe.js';
import { createBrowserEndpoint } from './browser-endpoint.js';
import { createRecipeEndpoint } from './recipe-endpoint.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});
const ref = { projectPath: '/trusted/project', workId: 'w-01', sessionId: 's-01' };
const result: StartRecipeResult = {
  workId: 'w-01', roomId: 'r-01', leadSessionId: 's-02', sessionIds: ['s-02', 's-03'], recipeId: 'builtin:plan-build', mode: 'free', existing: false,
};
async function setup() {
  const registry = createBrowserEndpoint({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, clients: () => [], roomsOf: () => [] });
  const start = vi.fn<(input: unknown) => Promise<StartRecipeResult>>(async () => result);
  const endpoint = createRecipeEndpoint({ authenticate: req => registry.authenticate(req), starter: { start } });
  const server = createServer((req, res) => endpoint.handle(req, res));
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const token = registry.register(ref);
  const post = (body: unknown, bearer: string = token) => new Promise<{ status: number; body: string }>((resolve) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ hostname: '127.0.0.1', port: address.port, method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Length': Buffer.byteLength(data) } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', () => resolve({ status: 0, body: '' })); req.end(data);
  });
  return { start, post };
}
const valid = { recipe: 'builtin:plan-build', goal: 'Export a plan' };

describe('agent recipe endpoint', () => {
  it('без токена — 401', async () => {
    const { post, start } = await setup();
    expect((await post(valid, 'nope')).status).toBe(401);
    expect(start).not.toHaveBeenCalled();
  });

  it('тело больше предела — 413', async () => {
    const { post, start } = await setup();
    expect((await post({ ...valid, goal: 'x'.repeat(AGENT_LIMITS.requestBytes + 10) })).status).toBe(413);
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['key', 'brief', 'origin'])('лишний ключ %s — bad_request, стартер не вызван', async (key) => {
    const { post, start } = await setup();
    const response = await post({ ...valid, [key]: 'x' });
    expect(JSON.parse(response.body)).toEqual({ ok: false, error: { code: 'bad_request', message: 'Unknown start_recipe argument.' } });
    expect(start).not.toHaveBeenCalled();
  });

  it('успех: вызывающий из токена, результат стартера как есть', async () => {
    const { post, start } = await setup();
    const response = await post({ ...valid, title: 'T', provider: 'claude' });
    expect(JSON.parse(response.body)).toEqual({ ok: true, result });
    expect(start).toHaveBeenCalledWith({
      projectPath: ref.projectPath, workId: ref.workId, recipeId: 'builtin:plan-build', goal: 'Export a plan',
      starter: { kind: 'session', sessionId: 's-01' }, title: 'T', provider: 'claude',
    });
  });

  it('HostError с data.code: mode — код и сообщение без изменений', async () => {
    const { post, start } = await setup();
    start.mockRejectedValueOnce(new HostError('conflict', 'mode: the recipe needs a mode', { code: 'mode' }));
    expect(JSON.parse((await post(valid)).body)).toEqual({ ok: false, error: { code: 'mode', message: 'mode: the recipe needs a mode' } });
  });

  it('обычная ошибка (хост ещё стартует) — bad_request', async () => {
    const { post, start } = await setup();
    start.mockRejectedValueOnce(new Error('the host is still starting'));
    expect(JSON.parse((await post(valid)).body)).toEqual({ ok: false, error: { code: 'bad_request', message: 'the host is still starting' } });
  });
});
