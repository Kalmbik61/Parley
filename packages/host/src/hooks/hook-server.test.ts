/**
 * Приёмник HTTP-хуков на настоящем `node:http` (план 2026-10-01, Task 2, «Тесты»; Review Focus 6):
 * отказы без тела, событие доходит до службы ленты с ref, удержанные хуки отвечают решением окна,
 * `{}` по PostToolUse, по таймауту и при закрытии.
 */

import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionRef } from '@parley/protocol';
import { fakeFeedDeps, REF, silentLog } from '../../test/feed-fakes.js';
import { createFeedService } from '../feed/feed-service.js';
import type { FeedService } from '../feed/feed-service.js';
import { createHookServer } from './hook-server.js';
import type { GuardedRequest, HookRequest, HookServer, HookServerOptions } from './hook-server.js';

const PROVIDER_SESSION = 'c-1';

it.each(['codex', 'kimi', 'opencode', 'grok'])('%s accepts projected guest events only under a Host-issued guest registration', async provider => {
  const { server, url } = await boot({ onHook: request => request.respond({}) });
  const body = { hook_event_name: 'UserPromptSubmit', session_id: PROVIDER_SESSION, prompt_id: 'synthetic-prompt', prompt: 'synthetic' };
  const ordinary = server.register(REF, PROVIDER_SESSION, provider);
  expect((await post(url, body, { token: ordinary })).status).toBe(400);
  const guest = server.register(REF, PROVIDER_SESSION, provider, undefined, { journal: true, guest: true });
  expect((await post(url, body, { token: ordinary })).status).toBe(401);
  expect((await post(url, body, { token: guest })).status).toBe(200);
  expect((await post(url, { ...body, session_id: 'foreign' }, { token: guest })).status).toBe(404);
});

interface Reply {
  status: number;
  body: string;
}

interface PostOptions {
  token?: string | null;
  session?: string | null;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
}

let servers: HookServer[] = [];
let services: FeedService[] = [];

afterEach(async () => {
  await Promise.all(services.map((service) => service.stop()));
  await Promise.all(servers.map((server) => server.close()));
  services = [];
  servers = [];
});

async function boot(
  overrides: Partial<HookServerOptions> = {},
  feedOptions: Parameters<typeof createFeedService>[1] = {},
) {
  const fakes = fakeFeedDeps();
  const service = createFeedService(fakes.deps, feedOptions);
  services.push(service);
  const log = silentLog();
  const seen: HookRequest[] = [];
  const server = createHookServer({
    log,
    onHook: (hook) => {
      seen.push(hook);
      service.onHook(hook);
    },
    ...overrides,
  });
  servers.push(server);
  const url = await server.listen();
  const token = server.register(REF, PROVIDER_SESSION);
  return { server, service, url, token, log, seen, fakes };
}

/** POST тела хука; `body` — объект (JSON) или готовая строка. */
function post(url: string, body: unknown, options: PostOptions = {}): Promise<Reply> {
  const target = new URL(url);
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...(options.token === null || options.token === undefined
      ? {}
      : { Authorization: `Bearer ${options.token}` }),
    ...(options.session === null ? {} : { 'X-Parley-Session': options.session ?? REF.sessionId }),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: options.path ?? target.pathname,
        method: options.method ?? 'POST',
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

const event = (name: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name: name,
  session_id: PROVIDER_SESSION,
  ...extra,
});
const preBash = event('PreToolUse', {
  tool_name: 'Bash',
  tool_input: { command: 'ls' },
  tool_use_id: 't1',
});
const permissionBash = event('PermissionRequest', {
  tool_name: 'Bash',
  tool_input: { command: 'ls' },
});
const postBash = event('PostToolUse', {
  tool_name: 'Bash',
  tool_input: { command: 'ls' },
  tool_response: { stdout: '', stderr: '' },
  tool_use_id: 't1',
});

/** Ждёт, пока условие станет истинным (запрос дошёл до службы). */
async function until(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('не дождались');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('отказы приёмника — без тела и в лог', () => {
  it('не POST /hooks — 404', async () => {
    const { url, token, log } = await boot();
    expect(await post(url, preBash, { token, method: 'GET' })).toEqual({ status: 404, body: '' });
    expect(await post(url, preBash, { token, path: '/other' })).toEqual({ status: 404, body: '' });
    expect(log.warn).toHaveBeenCalled();
  });

  it('нет токена, чужой токен, отозванный токен — 401; токена в логе нет', async () => {
    const { server, url, token, log } = await boot();
    expect(await post(url, preBash)).toEqual({ status: 401, body: '' });
    expect(await post(url, preBash, { token: 'f'.repeat(64) })).toEqual({ status: 401, body: '' });
    server.unregister(REF);
    expect(await post(url, preBash, { token })).toEqual({ status: 401, body: '' });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(token);
  });

  it('отклоняет SessionStart, если токен отозван до конца чтения тела', async () => {
    const { server, url, token, seen } = await boot();
    const oldStart = JSON.stringify(event('SessionStart', { source: 'startup' }));
    const headersReceived = once(server.http, 'request');
    const stale = request(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Parley-Session': REF.sessionId,
        'Content-Length': String(Buffer.byteLength(oldStart)),
      },
      agent: false,
    });
    const reply = once(stale, 'response');
    stale.flushHeaders();
    await headersReceived;
    server.unregister(REF);
    const freshToken = server.register(REF, PROVIDER_SESSION);
    stale.end(oldStart);

    const [response] = await reply;
    response.resume();
    expect(response.statusCode).toBe(401);
    expect(seen).toHaveLength(0);

    const freshStart = event('SessionStart', { source: 'resume' });
    expect(await post(url, freshStart, { token: freshToken })).toEqual({ status: 200, body: '{}' });
    expect(seen.map(({ body }) => body)).toEqual([freshStart]);
  });

  it('заголовок сессии не тот или нет его, чужой session_id тела — 404', async () => {
    const { url, token, seen } = await boot();
    expect(await post(url, preBash, { token, session: 's-02' })).toEqual({ status: 404, body: '' });
    expect(await post(url, preBash, { token, session: null })).toEqual({ status: 404, body: '' });
    expect(await post(url, { ...preBash, session_id: 'other' }, { token })).toEqual({
      status: 404,
      body: '',
    });
    expect(seen).toHaveLength(0);
  });

  it('токен одной сессии не открывает другую с тем же id в другой работе', async () => {
    const { server, url, token } = await boot();
    const other: SessionRef = { ...REF, workId: 'w-2' };
    const otherToken = server.register(other, 'c-2');
    expect(otherToken).not.toBe(token);
    expect(await post(url, { ...preBash, session_id: 'c-2' }, { token })).toEqual({
      status: 404,
      body: '',
    });
    expect((await post(url, { ...preBash, session_id: 'c-2' }, { token: otherToken })).status).toBe(
      200,
    );
  });

  it('тело больше предела — 413: и по Content-Length, и потоком без него', async () => {
    const { url, token, seen } = await boot({ bodyLimit: 1024 });
    const big = JSON.stringify({ ...preBash, pad: 'x'.repeat(2048) });
    expect(await post(url, big, { token })).toEqual({ status: 413, body: '' });

    // Потоком: Content-Length нет, тело приходит кусками.
    const status = await new Promise<number>((resolve, reject) => {
      const target = new URL(url);
      const req = request(
        {
          host: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'X-Parley-Session': REF.sessionId,
            'Transfer-Encoding': 'chunked',
          },
          agent: false,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        // Сервер оборвал соединение раньше, чем клиент дописал тело, — тоже отказ.
        if (error.code === 'EPIPE' || error.code === 'ECONNRESET') resolve(413);
        else reject(error);
      });
      req.write('x'.repeat(800));
      req.write('x'.repeat(800));
      req.end();
    });
    expect(status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it('невалидный JSON, не объект, событие не из списка ленты — 400', async () => {
    const { url, token, seen } = await boot();
    expect(await post(url, '{"hook_event_name":', { token })).toEqual({ status: 400, body: '' });
    expect(await post(url, '[1,2]', { token })).toEqual({ status: 400, body: '' });
    expect(await post(url, event('ConfigChange'), { token })).toEqual({ status: 400, body: '' });
    expect(await post(url, { session_id: PROVIDER_SESSION }, { token })).toEqual({
      status: 400,
      body: '',
    });
    expect(seen).toHaveLength(0);
  });

  it('мусор вместо HTTP и оборванный запрос хост не роняют', async () => {
    const { url, token } = await boot();
    const target = new URL(url);
    await new Promise<void>((resolve) => {
      const socket = connect(Number(target.port), target.hostname, () => {
        socket.write('NOT HTTP AT ALL\r\n\r\n');
      });
      socket.on('data', () => socket.destroy());
      socket.on('close', () => resolve());
      socket.on('error', () => resolve());
    });
    expect((await post(url, preBash, { token })).status).toBe(200);
  });
});

describe('приём событий', () => {
  it('верное событие доходит до службы с ref и получает {}', async () => {
    const { url, token, seen } = await boot();
    const reply = await post(url, preBash, { token });
    expect(reply).toEqual({ status: 200, body: '{}' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.ref).toEqual(REF);
    expect(seen[0]?.body['tool_use_id']).toBe('t1');
  });

  it('MessageDisplay: ответ уходит в том же тике, что и событие, — до пачки дельт', async () => {
    // Скорость доказывается строением, а не часами: `respond` вызван синхронно внутри `onHook`,
    // без ожидания таймера пачки. Часы на нагруженной машине флейкали бы.
    let syncAnswered = false;
    const fakes = fakeFeedDeps();
    const service = createFeedService(fakes.deps);
    services.push(service);
    const server = createHookServer({
      log: silentLog(),
      onHook: (hook) => {
        let answered = false;
        service.onHook({
          ...hook,
          respond: (json) => {
            answered = true;
            hook.respond(json);
          },
        });
        syncAnswered = answered;
      },
    });
    servers.push(server);
    const url = await server.listen();
    const token = server.register(REF, PROVIDER_SESSION);
    await post(url, event('UserPromptSubmit', { prompt: 'go' }), { token });

    const before = performance.now();
    const reply = await post(
      url,
      event('MessageDisplay', {
        message_id: 'm1',
        index: 0,
        delta: 'line\n'.repeat(200),
        final: false,
      }),
      { token },
    );
    const roundTrip = performance.now() - before;

    expect(reply).toEqual({ status: 200, body: '{}' });
    expect(syncAnswered).toBe(true);
    // Запас на порядок больше требования плана (10 мс): ловит только ожидание чего-то, не нагрузку.
    expect(roundTrip).toBeLessThan(1000);
  });

  it('SessionStart после /clear приносит новый session_id — сессия перепривязывается', async () => {
    const { url, token } = await boot();
    expect(
      (await post(url, event('SessionStart', { session_id: 'c-new', source: 'clear' }), { token }))
        .status,
    ).toBe(200);
    expect((await post(url, { ...preBash, session_id: 'c-new' }, { token })).status).toBe(200);
    expect((await post(url, preBash, { token })).status).toBe(404);
  });

  it('id сессии Claude не известен при регистрации — первый хук его запоминает', async () => {
    const { server, url } = await boot();
    const token = server.register(REF, null);
    expect((await post(url, { ...preBash, session_id: 'c-9' }, { token })).status).toBe(200);
    expect((await post(url, { ...preBash, session_id: 'c-10' }, { token })).status).toBe(404);
  });

  it('провайдер codex: события Codex проходят, MessageDisplay (только Claude) — 400', async () => {
    const { server, url } = await boot();
    const token = server.register(REF, null, 'codex');
    // PermissionRequest удерживается до решения окна, поэтому здесь берём событие без удержания
    const pre = await post(url, event('PreToolUse', { tool_name: 'Bash', tool_input: {} }), { token });
    expect(pre.status).toBe(200);
    expect((await post(url, event('SubagentStart', { agent_id: 'a1' }), { token })).status).toBe(200);
    expect((await post(url, event('MessageDisplay', { message_id: 'm', index: 0, delta: 'x' }), { token })).status).toBe(400);
  });

  it('qwen: the events of its system settings file are accepted, others are not', async () => {
    const { server, url } = await boot({ onHook: (hook) => hook.respond({}) });
    const token = server.register(REF, null, 'qwen');
    for (const name of ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
      'Stop', 'StopFailure', 'Notification', 'PermissionRequest']) {
      expect((await post(url, event(name, { tool_name: 'run_shell_command', tool_input: {} }), { token })).status).toBe(200);
    }
    for (const name of ['MessageDisplay', 'SubagentStart', 'PreCompact']) {
      expect((await post(url, event(name, {}), { token })).status).toBe(400);
    }
  });

  it('qwen: the feed answers every hook at once with {} (no window hold before its Chat branch)', async () => {
    const { server, url, fakes } = await boot();
    fakes.setSessions([{ ref: REF, provider: 'qwen' }]);
    const token = server.register(REF, null, 'qwen');
    for (const name of ['PermissionRequest', 'PreToolUse', 'UserPromptSubmit']) {
      const reply = await post(url, event(name, { tool_name: 'run_shell_command', tool_input: { command: 'ls' } }), { token });
      expect(reply).toMatchObject({ status: 200 });
      expect(JSON.parse(reply.body)).toEqual({});
    }
  });

  it('neutral family (unknown): no hook event is accepted; Claude-family ids keep theirs', async () => {
    const { server, url } = await boot();
    for (const provider of ['mystery']) {
      const token = server.register(REF, null, provider);
      expect((await post(url, event('PreToolUse', { tool_name: 'Bash', tool_input: {} }), { token })).status).toBe(400);
    }
    for (const provider of ['claude', 'glm', 'custom-kimi']) {
      const token = server.register(REF, null, provider);
      expect((await post(url, event('PreToolUse', { tool_name: 'Bash', tool_input: {} }), { token })).status).toBe(200);
    }
  });

  it('провайдер codex: первый хук с session_id привязывает id, чужой session_id не SessionStart — 404', async () => {
    const { server, url } = await boot();
    const token = server.register(REF, null, 'codex');
    expect((await post(url, event('SessionStart', { session_id: 'th-main' }), { token })).status).toBe(200);
    expect((await post(url, event('PreToolUse', { session_id: 'th-other', tool_name: 'Bash' }), { token })).status).toBe(404);
  });

  it('Node не оборвёт удержанный запрос: requestTimeout выключен, заголовки — по умолчанию', async () => {
    const { server } = await boot();
    expect(server.http.requestTimeout).toBe(0);
    expect(server.http.headersTimeout).toBe(60_000);
    expect(server.http.keepAliveTimeout).toBe(5_000);
    expect(server.http.address()).toMatchObject({ address: '127.0.0.1' });
    expect(server.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hooks$/);
  });
});

describe('удержанные хуки', () => {
  it('PermissionRequest ждёт и получает решение из feed.decide', async () => {
    const { url, token, service, seen } = await boot();
    await post(url, preBash, { token });
    const held = post(url, permissionBash, { token });
    await until(() => seen.length === 2);

    expect(
      service.decide(REF, 'permission:t1', {
        kind: 'permission',
        behavior: 'deny',
        message: 'No.',
      }),
    ).toEqual({
      applied: true,
      state: 'denied',
    });
    const reply = await held;
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'No.' },
      },
    });
  });

  it('PostToolUse того же вызова: удержанному {}', async () => {
    const { url, token, seen } = await boot();
    await post(url, preBash, { token });
    const held = post(url, permissionBash, { token });
    await until(() => seen.length === 2);

    await post(url, postBash, { token });
    expect(await held).toEqual({ status: 200, body: '{}' });
  });

  it('таймаут: {} и карточка stale', async () => {
    const { url, token, seen, service } = await boot({}, { pendingTimeoutMs: 100 });
    await post(url, preBash, { token });
    const held = post(url, permissionBash, { token });
    await until(() => seen.length === 2);

    expect(await held).toEqual({ status: 200, body: '{}' });
    const card = (await service.snapshot(REF)).items.find((item) => item.kind === 'permission');
    expect(card).toMatchObject({ state: 'stale' });
  });

  it('close(): висящим {}, дальше приёмник не слушает', async () => {
    const { server, url, token, seen } = await boot();
    await post(url, preBash, { token });
    const held = post(url, permissionBash, { token });
    await until(() => seen.length === 2);

    await server.close();
    expect(await held).toEqual({ status: 200, body: '{}' });
    expect(server.url()).toBeNull();
    expect(server.http.listening).toBe(false);
  });

  it('CLI оборвал удержанный запрос — карточка elsewhere', async () => {
    const { url, token, seen, service } = await boot();
    await post(url, preBash, { token });
    const target = new URL(url);
    const payload = JSON.stringify(permissionBash);
    const req = request({
      host: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Parley-Session': REF.sessionId,
        'Content-Length': String(Buffer.byteLength(payload)),
      },
    });
    req.on('error', () => {});
    req.end(payload);
    await until(() => seen.length === 2);
    req.destroy();

    await until(() => cardState(service) === 'elsewhere');
  });

  it('обработчик упал — хуку {}, приёмник жив', async () => {
    const log = silentLog();
    const server = createHookServer({
      log,
      onHook: () => {
        throw new Error('boom');
      },
    });
    servers.push(server);
    const url = await server.listen();
    const token = server.register(REF, PROVIDER_SESSION);
    expect(await post(url, preBash, { token })).toEqual({ status: 200, body: '{}' });
    expect(await post(url, preBash, { token })).toEqual({ status: 200, body: '{}' });
    expect(log.warn).toHaveBeenCalled();
  });
});

/** Состояние карточки разрешения: решение не того вида ничего не меняет и называет его. */
function cardState(service: FeedService): string {
  return service.decide(REF, 'permission:t1', { kind: 'question', answers: {} }).state;
}

describe('другие пути сервера (спека браузера 3.7; этап B2)', () => {
  it('POST на путь из routes уходит его обработчику без проверки токена хуков; GET туда и чужой путь — 404; origin — основа адреса', async () => {
    const seen: string[] = [];
    const { server, url, token } = await boot({
      routes: {
        '/agent/browser': (req, res) => {
          seen.push(req.method ?? '');
          res.writeHead(204).end();
        },
      },
    });
    const origin = server.origin();
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(url).toBe(`${origin}/hooks`);
    expect((await post(`${origin}/agent/browser`, {}, { token: null, session: null })).status).toBe(204);
    expect((await post(`${origin}/agent/browser`, {}, { token, method: 'GET' })).status).toBe(404);
    expect((await post(`${origin}/agent/other`, {}, { token })).status).toBe(404);
    expect((await post(`${origin}/__proto__`, {}, { token })).status).toBe(404);
    expect(seen).toEqual(['POST']);
    await server.close();
    expect(server.origin()).toBeNull();
  });

  it('без routes путь агента — 404, как любой чужой', async () => {
    const { server, url, token } = await boot();
    const origin = server.origin();
    expect(url).toBe(`${origin}/hooks`);
    expect((await post(`${origin}/agent/browser`, {}, { token })).status).toBe(404);
  });
});

describe('holdFirstTurn задаёт только регистрация хоста', () => {
  it('признак доходит до запроса без journal и очистки тела; тело хука его не подделывает', async () => {
    const { server, url, seen } = await boot();
    const body = {
      hook_event_name: 'PostToolUse', session_id: PROVIDER_SESSION,
      transcript_path: '/test/transcript', agent_transcript_path: '/test/agent', cwd: '/test/project', client_type: 'test',
      holdFirstTurn: true, journal: true,
    };
    const token = server.register(REF, PROVIDER_SESSION, 'claude', undefined, { holdFirstTurn: true });
    expect((await post(url, body, { token })).status).toBe(200);
    expect(seen[0]?.holdFirstTurn).toBe(true);
    expect(seen[0]?.journal).toBeUndefined();
    expect(seen[0]?.body).toEqual(body);
    const ordinary = server.register(REF, PROVIDER_SESSION);
    expect((await post(url, body, { token: ordinary })).status).toBe(200);
    expect(seen[1]?.holdFirstTurn).toBeUndefined();
    expect(seen[1]?.journal).toBeUndefined();
  });
});

describe('защищённые пути (guarded): та же проверка, что у /hooks', () => {
  const GUARDED = '/hooks/probe';

  async function bootGuarded(overrides: Partial<HookServerOptions> = {}) {
    const calls: GuardedRequest[] = [];
    const booted = await boot({
      guarded: {
        [GUARDED]: (request) => {
          calls.push(request);
          request.respond({ ref: request.ref, provider: request.provider, text: request.text });
        },
      },
      ...overrides,
    });
    return { ...booted, calls, probe: `${booted.server.origin()}${GUARDED}` };
  }

  it('верный токен и заголовок сессии: обработчик получает сессию из регистрации, провайдера, ревизию и тело; в ленту событие не идёт', async () => {
    const { server, probe, calls, seen } = await bootGuarded();
    const token = server.register(REF, PROVIDER_SESSION, 'claude', 'rev-9');
    const reply = await post(probe, { hook_event_name: 'SessionStart', source: 'compact' }, { token });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ ref: REF, provider: 'claude' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agentRevision).toBe('rev-9');
    expect(seen).toHaveLength(0);
  });

  it('чужой токен, нет токена, отозванный токен — 401; токен прежнего запуска после нового — 401; обработчик не вызван; токена в логе нет', async () => {
    const { server, probe, token, calls, log } = await bootGuarded();
    expect(await post(probe, {})).toEqual({ status: 401, body: '' });
    expect(await post(probe, {}, { token: 'f'.repeat(64) })).toEqual({ status: 401, body: '' });
    const fresh = server.register(REF, PROVIDER_SESSION);
    expect(await post(probe, {}, { token })).toEqual({ status: 401, body: '' });
    expect((await post(probe, {}, { token: fresh })).status).toBe(200);
    server.unregister(REF);
    expect(await post(probe, {}, { token: fresh })).toEqual({ status: 401, body: '' });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(token);
  });

  it('заголовок сессии не тот или нет его — 404; токен одной сессии не открывает другую', async () => {
    const { server, probe, token, calls } = await bootGuarded();
    expect(await post(probe, {}, { token, session: 's-02' })).toEqual({ status: 404, body: '' });
    expect(await post(probe, {}, { token, session: null })).toEqual({ status: 404, body: '' });
    const other: SessionRef = { ...REF, workId: 'w-2' };
    const otherToken = server.register(other, 'c-2', 'claude');
    // Тот же id сессии, но токен другой работы: сессию называет регистрация токена, не запрос.
    const reply = await post(probe, {}, { token: otherToken });
    expect(JSON.parse(reply.body).ref).toEqual(other);
    expect(calls).toHaveLength(1);
  });

  it('тело больше предела — 413 по Content-Length; GET и чужой путь — 404', async () => {
    const { probe, token, calls } = await bootGuarded({ bodyLimit: 1024 });
    expect(await post(probe, 'x'.repeat(2048), { token })).toEqual({ status: 413, body: '' });
    expect(await post(probe, {}, { token, method: 'GET' })).toEqual({ status: 404, body: '' });
    expect((await post(`${probe}/more`, {}, { token })).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it('close(): висящему защищённому запросу уходит {}', async () => {
    const held: GuardedRequest[] = [];
    const { server, probe, token } = await bootGuarded({ guarded: { [GUARDED]: (request) => void held.push(request) } });
    const pending = post(probe, {}, { token });
    await until(() => held.length === 1);
    await server.close();
    expect(await pending).toEqual({ status: 200, body: '{}' });
    expect(held[0]?.answered()).toBe(true);
  });
});

describe('ревизия агента запуска', () => {
  it('register запоминает ревизию, и она доходит до запроса хука; без неё поля нет', async () => {
    const { server, url, seen } = await boot();
    const withRevision = server.register(REF, PROVIDER_SESSION, 'claude', 'rev-1');
    await post(url, event('UserPromptSubmit', { prompt: 'x' }), { token: withRevision });
    expect(seen.at(-1)?.agentRevision).toBe('rev-1');
    const plain = server.register(REF, PROVIDER_SESSION);
    await post(url, event('UserPromptSubmit', { prompt: 'y' }), { token: plain });
    expect(seen.at(-1)).not.toHaveProperty('agentRevision');
  });
});
