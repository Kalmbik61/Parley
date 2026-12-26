/**
 * Маршрут хоста `POST /agent/tools` (спека хранилища 6.3, 6.4, 6.9, этап 1) на настоящем `node:http` и настоящем
 * `createToolRunner`: инструменты агента исполняются в процессе хоста, карту пишет он. Работа — временная
 * (`createWork`) с сессиями `s-01` и `s-02`; токены — настоящий реестр `createBrowserEndpoint`; подписки на изменения
 * работ — ручные, чтобы считать живые ожидания.
 */
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  AGENT_TOOLS_PATH,
  AGENT_TOOLS_REQUEST_BYTES,
  DEFAULT_CONFIG,
  HOST_NOT_RESPONDING,
  TASK_HUMAN,
  addRoom,
  addSession,
  createTask,
  createToolRunner,
  openTaskProject,
  readOpenRun,
  readTaskBacklog,
  releaseTask,
  workDb,
  buildRoleCatalog,
  createRemoteToolRunner,
  fingerprint,
  recordDefaults,
  createWork,
  ENGINE,
  HUMAN,
  readRegistry,
  readStoredMap,
  resolveProposal,
  updateMap,
  updateRegistry,
  workPaths,
  type FeedTool,
  type McpServerRecord,
  type ProviderRow,
  type ToolLaunch,
} from '@parley/core';
import { METHODS, feedItem, type SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeFeedDeps } from '../../test/feed-fakes.js';
import { createConsentsService } from '../consents/consents-service.js';
import { createFeedService, type FeedService } from '../feed/feed-service.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { Handler, RequestInfo } from '../context.js';
import { createConsentHandlers } from '../methods/consents.js';
import { createBrowserEndpoint } from './browser-endpoint.js';
import { createAttemptsEndpoint } from './attempts-endpoint.js';
import { hostToolContext, mapChangeSignal, turnBoundarySource } from './tool-context.js';
import { CALL_REPLAY_LIMIT, CALL_REPLAY_TTL_MS, createToolsEndpoint } from './tools-endpoint.js';

/** Ожидания идут через сеть и диск: запас на загруженную машину больше умолчания в секунду. */
const POLL = { timeout: 5_000 };

let servers: Server[] = [];
let home = '';
let project = '';
let workId = '';

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-tools-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-tools-project-'));
  process.env['PARLEY_HOME'] = home;
  workId = (await createWork(project, { title: 'Tools endpoint' })).work.id;
  await updateMap(project, workId, (map) => {
    addSession(map, { provider: 'claude', label: 'one', task: 'first' });
    addSession(map, { provider: 'claude', label: 'two', task: 'second' });
  });
});

afterEach(async () => {
  // Висящие запросы рвутся силой: иначе `close` ждал бы их до конца теста.
  await Promise.all(
    servers.map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
  servers = [];
  delete process.env['PARLEY_HOME'];
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Ответ маршрута со статусом 200: конверт `{ ok, result | error }`. */
interface Envelope {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

interface RawOptions {
  /** Токен запроса; `null` — без заголовка. По умолчанию — токен сессии `s-01`. */
  token?: string | null;
  signal?: AbortSignal;
}

async function boot(
  options: {
    now?: () => number;
    pollMs?: number;
    onList?: (ref: SessionRef, generation: number | null) => void;
    onMcpCall?: (ref: SessionRef, item: FeedTool) => void;
    openElicitationUrl?: (url: string, signal: AbortSignal) => Promise<void>;
    generationOf?: (ref: SessionRef) => number | null;
    refuseScheduledPrompt?: (ref: SessionRef, kind: 'approval' | 'question') => boolean;
  } = {},
) {
  const registry = createBrowserEndpoint({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, clients: () => [], roomsOf: () => [] });
  const ref: SessionRef = { projectPath: project, workId, sessionId: 's-01' };
  const ownToken = registry.register(ref);
  const listeners = new Set<() => void>();
  const mailListeners = new Set<() => void>();
  // Служба работ — ручная: `onChange` и `onMail` ведут отдельные подписки, и тест будит их по очереди.
  const works = {
    onChange: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onMail: (listener: () => void) => {
      mailListeners.add(listener);
      return () => {
        mailListeners.delete(listener);
      };
    },
  };
  // Сколько раз `get_map` на самом деле исполнился: повтор по тому же `callId` строки провайдеров не спрашивает.
  const providerRows = vi.fn(async (): Promise<ProviderRow[]> => []);
  // Подписка — та же `mapChangeSignal`, что у хоста; крупный `pollMs` гасит запасной опрос: проснуться можно только по сигналу.
  const standard = async (target: SessionRef, launch: ToolLaunch) => ({
    ...(await hostToolContext(target, launch, { providerRows, onWorksChange: mapChangeSignal(works as never) })),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
  });
  const contextFor = vi.fn(standard);
  // Журнал маршрута — свой, отдельный от журнала реестра токенов: тест смотрит только на то, что пишет `/agent/tools`.
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const broadcast = vi.fn();
  const noop = async () => {};
  const consents = createConsentsService({
    home, host: { broadcast, log }, trust: { grant: noop },
    continueLaunch: noop, refuseLaunch: noop, switchAgent: noop, tellRequester: noop,
    noticeFailure: vi.fn(), isLive: async () => false,
    ...(options.refuseScheduledPrompt === undefined ? {} : { refuseScheduledPrompt: options.refuseScheduledPrompt }),
  });
  const endpoint = createToolsEndpoint({
    requestMcpElicitation: (...args) => consents.requestMcpElicitation(...args),
    requestMcpCall: (...args) => consents.requestMcpCall(...args),
    authenticate: (req) => registry.authenticate(req),
    contextFor,
    log,
    ...(options.openElicitationUrl === undefined ? {} : { openElicitationUrl: options.openElicitationUrl }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.onList === undefined ? {} : { onList: options.onList }),
    ...(options.onMcpCall === undefined ? {} : { onMcpCall: options.onMcpCall }),
    ...(options.generationOf === undefined ? {} : { generationOf: options.generationOf }),
  });
  // Закрытия соединений считает сам тест: его слушатель `close` ставится раньше хостового, и когда счётчик вырос,
  // обработчик хоста этого же закрытия уже отработал.
  let closes = 0;
  const server = createServer((req, res) => {
    res.on('close', () => {
      closes += 1;
    });
    endpoint.handle(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${AGENT_TOOLS_PATH}`;

  const raw = (body: unknown, { token = ownToken, signal }: RawOptions = {}): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  const post = async (body: unknown, requestOptions?: RawOptions): Promise<Envelope> =>
    (await raw(body, requestOptions)).json() as Promise<Envelope>;
  return {
    registry,
    ref,
    token: ownToken,
    url,
    endpoint,
    contextFor,
    log,
    consents,
    broadcast,
    /** Обычная сборка контекста: тест подменяет `contextFor` на раз и зовёт её же после задержки. */
    standard,
    providerRows,
    raw,
    post,
    closes: () => closes,
    /** Живые подписки `wait_for` на изменения работ. */
    waiters: () => listeners.size,
    /** Живые подписки `wait_for` на записи писем. */
    mailWaiters: () => mailListeners.size,
    /** «Карта изменилась»: будит все ожидания, как `worksService.onChange`. */
    notify: () => {
      for (const listener of [...listeners]) listener();
    },
    /** «Записаны письма»: будит ожидания, как `worksService.onMail`; `works.changed` при этом нет. */
    notifyMail: () => {
      for (const listener of [...mailListeners]) listener();
    },
  };
}

// Каталог провайдеров (`field: "providers"`) — единственный ответ `get_map`, что ходит в `providerRows`: по нему и считается исполнение.
const getMapCall = (callId: string = randomUUID()) => ({ op: 'call', launch: {}, name: 'get_map', args: { field: 'providers' }, callId });
const sendCall = (text: string, callId: string = randomUUID()) => ({ op: 'call', launch: {}, name: 'send_message', args: { to: 's-02', text }, callId });
const waitCall = (callId: string = randomUUID()) => ({ op: 'call', launch: {}, name: 'wait_for', args: { target: 'inbox', timeoutSec: 600 }, callId });
const textOf = (envelope: Envelope): string => ((envelope.result as { content: { text: string }[] }).content[0] as { text: string }).text;
const toolNames = (envelope: Envelope): string[] => (envelope.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);

const mcpNames = ['mcp_find', 'mcp_call', 'mcp_read_resource', 'mcp_get_prompt'];
const fixtureTransport = {
  kind: 'stdio' as const,
  command: process.execPath,
  args: [fileURLToPath(new URL('../../test/fixtures/mcp/call-server.mjs', import.meta.url))],
  env: {},
};
const serverRecord = (overrides: Partial<McpServerRecord> = {}): McpServerRecord => ({
  ...recordDefaults(fixtureTransport),
  id: 'fixture',
  title: 'Fixture',
  auth: 'none',
  transport: fixtureTransport,
  fingerprint: fingerprint(fixtureTransport),
  policy: 'allow',
  ...overrides,
});

describe('MCP реестр в инструментах сессии', () => {
  it('обновляет одну строку ленты при старте, прогрессе и завершении вызова MCP', async () => {
    const at = Date.parse('2026-12-04T00:00:00.000Z');
    let now = at;
    let feed: FeedService | undefined = undefined;
    const updates: FeedTool[] = [];
    const { endpoint, ref, post } = await boot({
      now: () => now,
      onMcpCall(target, item) {
        updates.push(item);
        feed?.mcpCall(target, item);
        if (item.mcp?.progress !== undefined) now = at + 2000;
      },
    });
    feed = createFeedService(fakeFeedDeps([{ ref, provider: 'claude' }]).deps);
    const call = (tool: string, args: Record<string, unknown> = {}) => ({
      op: 'call', launch: {}, name: 'mcp_call', callId: randomUUID(),
      args: { server: 'fixture', tool, arguments: args },
    });
    try {
      await updateRegistry(() => [serverRecord({
        transport: { ...fixtureTransport, env: { FIXTURE_PROGRESS_SECRET: 'fixture-env-secret' } },
      })]);
      const request = call('slow', { ms: 350, apiKey: 'fixture-argument-secret' });
      const pending = post(request);
      await expect.poll(async () => (await feed.snapshot(ref)).items[0], POLL).toMatchObject({
        status: 'running', mcp: { progress: { progress: 2, total: 5 } },
      });
      expect((await pending).result).toMatchObject({ content: [{ text: 'done' }] });

      const [started, progressing, finished] = updates.map(item => feedItem.parse(item));
      expect(updates).toHaveLength(3);
      expect(started).toMatchObject({ kind: 'tool', name: 'fixture.slow', status: 'running', input: {}, mcp: {} });
      expect(progressing).toMatchObject({
        id: started!.id, status: 'running',
        mcp: { progress: { progress: 2, total: 5, message: 'Обработка [redacted] [redacted]' } },
      });
      expect(finished).toMatchObject({
        id: started!.id, status: 'done', endedAt: new Date(at + 2000).toISOString(), mcp: { outcome: 'ok' },
      });
      expect(updates[2]!.mcp?.progress).toBeUndefined();
      expect(JSON.stringify(updates)).not.toMatch(/fixture-(env|argument)-secret/);

      await post(request);
      expect(updates).toHaveLength(3);
      expect((await post(call('unknown'))).result).toMatchObject({ isError: true });
      expect((await feed.snapshot(ref)).items).toEqual([
        finished,
        expect.objectContaining({ name: 'fixture.unknown', status: 'failed', mcp: { outcome: 'error' } }),
      ]);
    } finally {
      endpoint.forget(ref);
      feed.stop();
    }
  });

  it('показывает новую запись в уже запущенной сессии и вызывает её инструмент через удалённый исполнитель', async () => {
    const { endpoint, ref, url, token, contextFor } = await boot();
    const runner = createRemoteToolRunner({ url, token }, {});
    const call = (name: string, args: Record<string, unknown> = {}) => runner.call(name, args, undefined);
    try {
      expect((await runner.list()).map(tool => tool.name)).toEqual(expect.arrayContaining(mcpNames));
      const first = await call('mcp_find');
      expect(JSON.parse((first.content[0] as { text: string }).text).servers).toEqual([]);

      await updateRegistry(() => [serverRecord()]);
      const compact = await call('mcp_find', { query: 'big_text' });
      expect(JSON.stringify(compact)).toContain('big_text');
      expect(JSON.stringify(compact)).not.toContain('inputSchema');
      const detail = await call('mcp_find', { server: 'fixture' });
      const catalog = JSON.parse((detail.content[0] as { text: string }).text);
      expect(catalog.servers).toMatchObject([{
        id: 'fixture',
        status: 'ready',
        tools: expect.arrayContaining([expect.objectContaining({ name: 'big_text', inputSchema: {
          type: 'object', properties: { bytes: { type: 'integer' }, parts: { type: 'integer' } }, additionalProperties: false,
        } })]),
        resources: expect.arrayContaining([expect.objectContaining({ uri: 'fixture://note' })]),
        prompts: expect.arrayContaining([expect.objectContaining({ name: 'note' })]),
      }]);
      const answer = await call('mcp_call', { server: 'fixture', tool: 'blob', arguments: { bytes: 3 } });
      expect(answer.content).toEqual([{ type: 'image', mimeType: 'image/png', data: 'Wlpa' }]);
      expect(contextFor).toHaveBeenCalledTimes(1);
    } finally {
      endpoint.forget(ref);
    }
  });

  it('не открывает запись другого проекта или выключенный сервер даже при явном обращении', async () => {
    const { endpoint, ref, url, token } = await boot();
    const runner = createRemoteToolRunner({ url, token }, {});
    await updateRegistry(() => [
      serverRecord({ id: 'other', projects: [path.join(project, 'other')] }),
      serverRecord({ id: 'disabled', enabled: false }),
      serverRecord({ id: 'own', projects: [project] }),
    ]);
    try {
      expect((await runner.list()).map(tool => tool.name)).toEqual(expect.arrayContaining(mcpNames));
      const catalog = await runner.call('mcp_find', {}, undefined);
      expect(JSON.parse((catalog.content[0] as { text: string }).text).servers.map((r: { id: string }) => r.id)).toEqual(['own']);
      for (const server of ['other', 'disabled']) {
        expect(await runner.call('mcp_find', { server }, undefined)).toMatchObject({ isError: true });
        expect(await runner.call('mcp_call', { server, tool: 'big_text', arguments: { bytes: 2 } }, undefined)).toMatchObject({ isError: true });
        expect(await runner.call('mcp_read_resource', { server, uri: 'fixture://note' }, undefined)).toMatchObject({ isError: true });
        expect(await runner.call('mcp_get_prompt', { server, name: 'note' }, undefined)).toMatchObject({ isError: true });
      }
    } finally {
      endpoint.forget(ref);
    }
  });

  it('отменяет внешний вызов и не исполняет его повторно с тем же callId', async () => {
    const onMcpCall = vi.fn();
    const { endpoint, ref, post, raw } = await boot({ onMcpCall });
    await updateRegistry(() => [serverRecord()]);
    const launch = {};
    const marker = path.join(home, 'cancelled.json');
    const controller = new AbortController();
    const call = {
      op: 'call', launch, callId: randomUUID(), name: 'mcp_call',
      args: { server: 'fixture', tool: 'slow', arguments: { ms: 1500, marker } },
    };
    try {
      // Соединение уже готово, чтобы обрывать именно `tools/call`, а не запуск процесса.
      await post({ op: 'call', launch, callId: randomUUID(), name: 'mcp_find', args: { server: 'fixture' } });
      const pending = raw(call, { signal: controller.signal });
      const cancellation = setTimeout(() => controller.abort(), 150);
      try {
        await expect(pending).rejects.toThrow();
      } finally {
        clearTimeout(cancellation);
      }
      await expect.poll(() => readFile(marker, 'utf8'), POLL).toContain('requestId');
      expect((await post(call)).result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('cancelled') }] });
      expect(onMcpCall).toHaveBeenCalledTimes(2);
      expect(onMcpCall).toHaveBeenLastCalledWith(ref, expect.objectContaining({
        name: 'fixture.slow', status: 'rejected', mcp: { outcome: 'cancelled' },
      }));
    } finally {
      endpoint.forget(ref);
    }
  });

  it('отличает тайм-аут MCP от других ошибок вызова', async () => {
    const onMcpCall = vi.fn();
    const { endpoint, ref, post } = await boot({ onMcpCall });
    try {
      await updateRegistry(() => [serverRecord({ timeoutSec: 1 })]);
      const result = await post({
        op: 'call', launch: {}, name: 'mcp_call', callId: randomUUID(),
        args: { server: 'fixture', tool: 'slow', arguments: { ms: 5000 } },
      });
      expect(result.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('timed out') }] });
      expect(onMcpCall).toHaveBeenLastCalledWith(ref, expect.objectContaining({
        name: 'fixture.slow', status: 'failed', mcp: { outcome: 'timeout' },
      }));
    } finally {
      endpoint.forget(ref);
    }
  });

  it('mcpServerChanged снимает failing у сервера: следующий вызов подключается заново', async () => {
    const { endpoint, ref, url, token } = await boot();
    const runner = createRemoteToolRunner({ url, token }, {});
    const call = (tool: string, args: Record<string, unknown> = {}) =>
      runner.call('mcp_call', { server: 'fixture', tool, arguments: args }, undefined);
    await updateRegistry(() => [serverRecord()]);
    try {
      for (let attempt = 0; attempt < 3; attempt++) expect(await call('boom', { code: 3 })).toMatchObject({ isError: true });
      expect(await call('big_text', { bytes: 2 })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('failing') }] });
      await endpoint.mcpServerChanged('fixture');
      expect((await call('big_text', { bytes: 2 })).content).toEqual([{ type: 'text', text: 'xx' }]);
    } finally {
      endpoint.forget(ref);
    }
  });

  it('применяет актуальный список разрешённых инструментов, сохраняя доступ к ресурсам и промптам', async () => {
    const { endpoint, ref, url, token } = await boot();
    const runner = createRemoteToolRunner({ url, token }, {});
    const call = (name: string, args: Record<string, unknown> = {}) => runner.call(name, { server: 'fixture', ...args }, undefined);
    await updateRegistry(() => [serverRecord({ policy: { allow: ['big_text'] } })]);
    try {
      const catalog = await call('mcp_find');
      expect(JSON.parse((catalog.content[0] as { text: string }).text).servers[0].tools.map((tool: { name: string }) => tool.name)).toEqual(['big_text']);
      const request = { tool: 'big_text', arguments: { bytes: 2 } };
      expect((await call('mcp_call', request)).content).toEqual([{ type: 'text', text: 'xx' }]);
      await updateRegistry(() => [serverRecord({ policy: { allow: [] } })]);
      expect(await call('mcp_call', request)).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/policy|allow/i) }] });
      expect((await call('mcp_read_resource', { uri: 'fixture://note' })).content).toEqual([{ type: 'text', text: expect.stringContaining('короткий ресурс') }]);
      expect((await call('mcp_get_prompt', { name: 'note', arguments: { text: 'Тест промпта' } })).content).toEqual([{ type: 'text', text: expect.stringContaining('Тест промпта') }]);
    } finally {
      endpoint.forget(ref);
    }
  });

  const askCall = (tool = 'big_text', args: Record<string, unknown> = { bytes: 2 }) => ({
    op: 'call', launch: {}, callId: randomUUID(), name: 'mcp_call',
    args: { server: 'fixture', tool, arguments: args },
  });

  const elicitationRecord = (overrides: Partial<McpServerRecord> = {}) => serverRecord({
    transport: { ...fixtureTransport, args: [fileURLToPath(new URL('../../test/fixtures/mcp/elicitation-server.mjs', import.meta.url))] },
    ...overrides,
  });

  it('honours MCP tool policies when a scheduled session cannot wait for consent', async () => {
    const refuseScheduledPrompt = vi.fn(() => true);
    const { endpoint, ref, post, consents, broadcast } = await boot({ refuseScheduledPrompt });
    try {
      await updateRegistry(() => [serverRecord({ policy: { allow: ['big_text'] } })]);
      expect(textOf(await post(askCall()))).toBe('xx');
      expect((await post(askCall('blob'))).result).toMatchObject({
        isError: true, content: [{ type: 'text', text: expect.stringMatching(/not allowed by the policy/i) }],
      });
      expect(refuseScheduledPrompt).not.toHaveBeenCalled();

      await updateRegistry(() => [serverRecord({ policy: 'ask', timeoutSec: 1 })]);
      expect((await post(askCall())).result).toMatchObject({
        isError: true, content: [{ type: 'text', text: expect.stringMatching(/scheduled agent.*permission request/i) }],
      });
      expect(refuseScheduledPrompt.mock.calls).toEqual([[ref, 'approval']]);
      expect(consents.list()).toEqual([]);
      expect(consents.heldFor(ref)).toBe(false);
      expect(broadcast).not.toHaveBeenCalled();
      expect((await readRegistry())[0]?.policy).toBe('ask');
    } finally {
      consents.stop();
      endpoint.forget(ref);
    }
  });

  it.each([{}, { url: 'https://example.test/' }])('declines scheduled MCP elicitation without a card (%j)', async (args) => {
    const refuseScheduledPrompt = vi.fn(() => true);
    const openElicitationUrl = vi.fn(async () => {});
    const { endpoint, ref, post, consents, broadcast } = await boot({ refuseScheduledPrompt, openElicitationUrl });
    await updateRegistry(() => [elicitationRecord({ timeoutSec: 1 })]);
    try {
      expect((await post(askCall('elicit', args))).result).toMatchObject({
        structuredContent: { result: { action: 'decline' } },
      });
      expect(refuseScheduledPrompt.mock.calls).toEqual([[ref, 'question']]);
      expect(consents.list()).toEqual([]);
      expect(consents.heldFor(ref)).toBe(false);
      expect(broadcast).not.toHaveBeenCalled();
      expect(openElicitationUrl).not.toHaveBeenCalled();
    } finally {
      consents.stop();
      endpoint.forget(ref);
    }
  });

  it('показывает форму во время вызова и передаёт все типы полей в MCP', async () => {
    const { endpoint, ref, post, consents, broadcast, log } = await boot();
    await updateRegistry(() => [elicitationRecord()]);
    const response = post(askCall('elicit', {}));
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const [card] = consents.list();
      expect(card).toMatchObject({
        kind: 'mcp-elicitation', ref, server: 'fixture', message: 'Choose fixture values', mode: 'form',
        fields: [
          { name: 'name', type: 'string', required: true },
          { name: 'amount', type: 'number', required: true },
          { name: 'count', type: 'integer', required: true },
          { name: 'enabled', type: 'boolean', required: true },
          { name: 'color', type: 'enum', required: true },
        ],
      });
      const decide = createConsentHandlers({ consents, home })['consents.decide'] as Handler<'consents.decide'>;
      const phone = { client: { role: 'remote' } } as RequestInfo;
      const values = { name: 'fixture-private-value', amount: 2.5, count: 0, enabled: false, color: 'green' };
      for (const invalid of [
        {}, { ...values, name: 12 }, { ...values, amount: '2.5' }, { ...values, count: 0.1 },
        { ...values, enabled: 'false' }, { ...values, color: 'blue' }, { ...values, extra: true },
      ]) {
        const params = METHODS['consents.decide'].parse({ id: card!.id, decision: 'allow', elicitationValues: invalid });
        await expect(decide(params, phone)).rejects.toMatchObject({ code: 'bad_request' });
      }
      const params = METHODS['consents.decide'].parse({ id: card!.id, decision: 'allow', elicitationValues: values });
      expect(await decide(params, phone)).toMatchObject({ applied: true });
      expect((await response).result).toMatchObject({
        structuredContent: { capability: { form: {}, url: {} }, result: { action: 'accept', content: values } },
      });
      expect(broadcast).toHaveBeenCalledWith('consents.changed', { upsert: [card], removed: [] });
      expect(broadcast).toHaveBeenCalledWith('consents.changed', { upsert: [], removed: [card!.id] });
      for (const spy of [broadcast, log.info, log.warn, log.error]) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain(values.name);
      }
    } finally {
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it.each([['deny', 'decline'], ['cancel', 'cancel'], [null, 'cancel']] as const)(
    'возвращает исход формы %s → %s', async (decision, action) => {
      const { endpoint, ref, post, consents } = await boot();
      await updateRegistry(() => [elicitationRecord({ timeoutSec: 1 })]);
      const response = post(askCall('elicit', {}));
      try {
        await expect.poll(() => consents.list(), POLL).toHaveLength(1);
        if (decision !== null) {
          const decide = createConsentHandlers({ consents, home })['consents.decide'] as Handler<'consents.decide'>;
          const params = METHODS['consents.decide'].parse({ id: consents.list()[0]!.id, decision });
          await decide(params, { client: { role: 'remote' } } as RequestInfo);
        }
        expect((await response).result).toMatchObject({ structuredContent: { result: { action } } });
        expect(consents.list()).toEqual([]);
      } finally {
        endpoint.forget(ref);
        consents.stop();
      }
    },
  );

  it.each([
    { type: 'object', properties: { nested: { type: 'object', properties: {} } } },
    { type: 'object', properties: { text: { type: 'string', pattern: '^abc' } } },
    { type: 'object', properties: {}, required: ['missing'] },
  ])('отклоняет неподдерживаемую схему без карточки: %j', async (schema) => {
    const { endpoint, ref, post, consents, broadcast } = await boot();
    await updateRegistry(() => [elicitationRecord()]);
    try {
      expect((await post(askCall('elicit', { schema }))).result).toMatchObject({
        structuredContent: { result: { action: 'decline' } },
      });
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it.each(['call', 'session'] as const)('снимает форму при отмене: %s', async (cancel) => {
    const { endpoint, ref, post, consents } = await boot();
    await updateRegistry(() => [elicitationRecord()]);
    const controller = new AbortController();
    const response = post(askCall('elicit', {}), { signal: controller.signal }).catch(() => null);
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const id = consents.list()[0]!.id;
      if (cancel === 'call') controller.abort();
      else endpoint.forget(ref);
      await expect.poll(() => consents.list(), POLL).toEqual([]);
      expect(await consents.decide(id, 'allow')).toMatchObject({ applied: false });
      await response;
    } finally {
      controller.abort();
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it('открывает URL только после подтверждения и ждёт совпадающий complete', async () => {
    const openElicitationUrl = vi.fn(async () => {});
    const { endpoint, ref, post, consents, log } = await boot({ openElicitationUrl });
    const url = 'https://example.test/sign-in?fixture=private-url-query';
    const completeMarker = path.join(home, 'complete');
    await updateRegistry(() => [elicitationRecord()]);
    let settled = false;
    const response = post(askCall('elicit', { url, completeMarker })).finally(() => { settled = true; });
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const [card] = consents.list();
      expect(card).toMatchObject({ kind: 'mcp-elicitation', mode: 'url', ref, url, message: 'Open the fixture site' });
      expect(openElicitationUrl).not.toHaveBeenCalled();
      await consents.decide(card!.id, 'allow');
      await expect.poll(() => openElicitationUrl, POLL).toHaveBeenCalledWith(url, expect.any(AbortSignal));
      expect(settled).toBe(false);
      await writeFile(completeMarker, '');
      expect((await response).result).toMatchObject({ structuredContent: { result: { action: 'accept' } } });
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain('private-url-query');
    } finally {
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it('отменяет подтверждённый URL без уведомления на общем тайм-ауте вызова', async () => {
    const openElicitationUrl = vi.fn(async () => {});
    const { endpoint, ref, post, consents } = await boot({ openElicitationUrl });
    await updateRegistry(() => [elicitationRecord({ timeoutSec: 1 })]);
    const response = post(askCall('elicit', { url: 'https://example.test/' }));
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      await consents.decide(consents.list()[0]!.id, 'allow');
      expect((await response).result).toMatchObject({ structuredContent: { result: { action: 'cancel' } } });
      expect(openElicitationUrl).toHaveBeenCalledTimes(1);
      expect(consents.list()).toEqual([]);
    } finally {
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it('не показывает карточку для URL с неподдерживаемой схемой', async () => {
    const openElicitationUrl = vi.fn(async () => {});
    const { endpoint, ref, post, consents, broadcast } = await boot({ openElicitationUrl });
    await updateRegistry(() => [elicitationRecord()]);
    try {
      expect((await post(askCall('elicit', { url: 'file:///tmp/fixture' }))).result).toMatchObject({
        structuredContent: { result: { action: 'decline' } },
      });
      expect(openElicitationUrl).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it('отклоняет запрос на общем соединении и вне вызова инструмента', async () => {
    const { endpoint, ref, post, consents, broadcast } = await boot();
    try {
      await updateRegistry(() => [elicitationRecord()]);
      const list = await post({ ...askCall(), name: 'mcp_find', args: { server: 'fixture' } });
      expect(JSON.stringify(list.result)).toContain('decline');
      await updateRegistry(() => [elicitationRecord({ scope: 'shared' })]);
      expect((await post(askCall('elicit', {}))).result).toMatchObject({
        structuredContent: { result: { action: 'decline' } },
      });
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      endpoint.forget(ref);
      consents.stop();
    }
  });

  it('держит вызов до ответа, не раскрывает значения аргументов и возвращает отказ агенту', async () => {
    const { endpoint, ref, post, consents, broadcast } = await boot();
    await updateRegistry(() => [serverRecord({ policy: 'ask', transport: { ...fixtureTransport, env: { TOKEN: 'fixture-secret' } } })]);
    let settled = false;
    const response = post(askCall('big_text', { bytes: 2, token: 'fixture-secret', ['x'.repeat(800)]: 'long' }))
      .finally(() => { settled = true; });
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const [card] = consents.list();
      expect(card).toMatchObject({ kind: 'mcp-call', ref, server: 'fixture', tool: 'big_text', hints: { readOnlyHint: true } });
      const preview = card?.kind === 'mcp-call' ? card.argumentPreview : '';
      expect(preview).toContain('bytes');
      expect(preview.length).toBeLessThanOrEqual(240);
      expect(JSON.stringify(card)).not.toContain('fixture-secret');
      expect(settled).toBe(false);
      expect(broadcast).toHaveBeenCalledWith('consents.changed', { upsert: [card], removed: [] });
      expect(await consents.decide(card!.id, 'deny', 'phone')).toEqual({ applied: true, state: 'denied' });
      expect((await response).result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/denied/i) }] });
      expect((await readRegistry())[0]?.policy).toBe('ask');
      expect(consents.list()).toEqual([]);
    } finally {
      consents.stop();
      endpoint.forget(ref);
    }
  });

  it('разрешает один вызов без записи, а постоянное разрешение пропускает следующий вызов без карточки', async () => {
    const { endpoint, ref, post, consents, broadcast } = await boot();
    const decide = createConsentHandlers({ consents, home })['consents.decide'] as Handler<'consents.decide'>;
    const phone = { client: { role: 'remote' } } as RequestInfo;
    await updateRegistry(() => [serverRecord({ policy: 'ask' })]);
    try {
      const once = post(askCall());
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      expect(await consents.decide(consents.list()[0]!.id, 'allow')).toEqual({ applied: true, state: 'allowed' });
      expect(textOf(await once)).toBe('xx');
      expect((await readRegistry())[0]?.policy).toBe('ask');

      const always = post(askCall());
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const decision = METHODS['consents.decide'].parse({ id: consents.list()[0]!.id, decision: 'always-allow' });
      expect(await decide(decision, phone)).toEqual({ applied: true, state: 'allowed' });
      expect((await readRegistry())[0]?.policy).toEqual({ allow: ['big_text'], others: 'ask' });
      expect(textOf(await always)).toBe('xx');
      broadcast.mockClear();
      expect(textOf(await post(askCall()))).toBe('xx');
      expect(consents.list()).toEqual([]);
      expect(broadcast).not.toHaveBeenCalled();

      // Остальные инструменты не закрыты: они видны в каталоге, а вызов даёт карточку, а не отказ.
      const catalog = await post({ ...askCall(), name: 'mcp_find', args: { server: 'fixture' } });
      expect(JSON.parse(textOf(catalog)).servers[0].tools.map((tool: { name: string }) => tool.name)).toContain('blob');
      const other = post(askCall('blob'));
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      expect(consents.list()[0]).toMatchObject({ kind: 'mcp-call', tool: 'blob' });
      expect(await consents.decide(consents.list()[0]!.id, 'deny')).toEqual({ applied: true, state: 'denied' });
      expect((await other).result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/denied/i) }] });
      expect((await readRegistry())[0]?.policy).toEqual({ allow: ['big_text'], others: 'ask' });

      // «Разрешать» для второго инструмента дописывает его в список, others остаётся.
      const second = post(askCall('blob', { bytes: 3 }));
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      await consents.decide(consents.list()[0]!.id, 'always-allow');
      await second;
      expect((await readRegistry())[0]?.policy).toEqual({ allow: ['big_text', 'blob'], others: 'ask' });
    } finally {
      consents.stop();
      endpoint.forget(ref);
    }
  });

  it('снимает карточку при отмене HTTP-вызова и отклоняет запоздалое решение', async () => {
    const { endpoint, ref, post, consents, broadcast } = await boot();
    await updateRegistry(() => [serverRecord({ policy: 'ask' })]);
    const controller = new AbortController();
    const call = askCall();
    const response = expect(post(call, { signal: controller.signal })).rejects.toThrow();
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const { id } = consents.list()[0]!;
      controller.abort();
      await response;
      await expect.poll(() => consents.list(), POLL).toEqual([]);
      expect(broadcast).toHaveBeenCalledWith('consents.changed', { upsert: [], removed: [id] });
      expect(await consents.decide(id, 'always-allow')).toMatchObject({ applied: false });
      expect((await readRegistry())[0]?.policy).toBe('ask');
      expect((await post(call)).result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('cancelled') }] });
    } finally {
      controller.abort();
      consents.stop();
      endpoint.forget(ref);
    }
  });

  it('возвращает тайм-аут ожидания согласия и удаляет карточку', async () => {
    const { endpoint, ref, post, consents, broadcast } = await boot();
    await updateRegistry(() => [serverRecord({ policy: 'ask', timeoutSec: 1 })]);
    const response = post(askCall());
    try {
      await expect.poll(() => consents.list(), POLL).toHaveLength(1);
      const { id } = consents.list()[0]!;
      expect((await response).result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('timed out after 1 s') }] });
      expect(consents.list()).toEqual([]);
      expect(broadcast).toHaveBeenCalledWith('consents.changed', { upsert: [], removed: [id] });
    } finally {
      consents.stop();
      endpoint.forget(ref);
    }
  });
});

/**
 * Только заголовки с заявленным `Content-Length`, без тела: хост обязан отказать по одному заголовку, не дожидаясь тела
 * (иначе тест повис бы). Статус при этом приходит всегда: клиент, ещё пишущий мегабайт тела, мог бы получить сброс
 * соединения вместо ответа, и тест на 413 мигал бы под нагрузкой.
 */
function statusForDeclaredLength(url: string, token: string, contentLength: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const target = new URL(url);
    const socket = connect({ host: target.hostname, port: Number(target.port) });
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      const status = /^HTTP\/1\.1 (\d{3}) /.exec(received)?.[1];
      if (status === undefined) reject(new Error(`no HTTP status in the reply: ${JSON.stringify(received.slice(0, 80))}`));
      else resolve(Number(status));
    });
    socket.write(
      [
        `POST ${target.pathname} HTTP/1.1`,
        `Host: ${target.host}`,
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        `Content-Length: ${contentLength}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n'),
    );
  });
}

describe('маршрут /agent/tools: инструменты агента в процессе хоста (спека хранилища 6.3)', () => {
  it('runs a tool for the bearer session and writes the map in the host process', async () => {
    const { post } = await boot();
    const reply = await post(sendCall('hi'));
    expect(reply.ok).toBe(true);
    expect((reply.result as { isError?: boolean }).isError).not.toBe(true);
    expect((readStoredMap(project, workId)).messages.at(-1)).toMatchObject({ from: 's-01', to: ['s-02'], text: 'hi' });
  });

  it('a replayed callId does not run the tool twice', async () => {
    const { post } = await boot();
    const body = sendCall('once');
    const replies = [...(await Promise.all([post(body), post(body)])), await post(body)];
    expect((readStoredMap(project, workId)).messages.filter((message) => message.text === 'once')).toHaveLength(1);
    // Все три получили один и тот же результат: тот же номер письма.
    expect(new Set(replies.map(textOf)).size).toBe(1);
  });

  it('accepts launch.toolProfile from an older MCP server and lists the full set, without browser tools or create_session', async () => {
    const { post } = await boot();
    const reply = await post({ op: 'list', launch: { toolProfile: 'short' } });
    expect(reply.ok).toBe(true);
    const names = toolNames(reply);
    expect(names).toEqual(expect.arrayContaining(['get_map', 'remember', 'memory_read', 'search_history']));
    expect(names).not.toContain('create_session');
    expect(names.filter((name) => name.startsWith('browser_'))).toEqual([]);
  });

  it('closing the request aborts a pending wait_for', async () => {
    const { post, waiters } = await boot();
    const controller = new AbortController();
    const pending = post(waitCall(), { signal: controller.signal }).catch(() => null);
    await expect.poll(() => waiters(), POLL).toBe(1);
    controller.abort();
    await pending;
    await expect.poll(() => waiters(), POLL).toBe(0);
  });

  it('a wait_for whose connection dropped does not leave its aborted outcome under the callId', async () => {
    const { post, waiters } = await boot();
    const body = waitCall();
    const controller = new AbortController();
    const dropped = post(body, { signal: controller.signal }).catch(() => null);
    await expect.poll(() => waiters(), POLL).toBe(1);
    controller.abort();
    await dropped;
    await expect.poll(() => waiters(), POLL).toBe(0);
    // Пока агент переподключался, пришло письмо. Хранись под callId исход отменённого ожидания (`running`), повтор
    // получил бы его; повтор исполняется заново и видит письмо.
    await updateMap(project, workId, (map, letters) => {
      letters.add({ roomId: null, from: 's-02', to: ['s-01'], text: 'wake up', kind: 'note' });
    });
    const retried = await post(body);
    expect(JSON.parse(textOf(retried))).toMatchObject({ state: 'message' });
  });

  it('wait_for(inbox), закончившийся с письмом до обрыва соединения: повтор с тем же callId получает то же письмо из сохранённого результата, а не новое пустое ожидание', async () => {
    const { token, url, waiters, closes, notify, post } = await boot();
    const body = waitCall();
    // Сырой сокет: клиент шлёт запрос, ответа не читает и бросает соединение, как агент, потерявший ответ.
    const target = new URL(url);
    const payload = JSON.stringify(body);
    const socket = connect({ host: target.hostname, port: Number(target.port) });
    socket.on('error', () => {});
    socket.write(
      [
        `POST ${target.pathname} HTTP/1.1`,
        `Host: ${target.host}`,
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: close',
        '',
        payload,
      ].join('\r\n'),
    );
    await expect.poll(() => waiters(), POLL).toBe(1);
    await updateMap(project, workId, (map, letters) => {
      letters.add({ roomId: null, from: 's-02', to: ['s-01'], text: 'lost reply', kind: 'note' });
    });
    notify();
    // Ожидание закончилось, письмо отдано и отмечено прочитанным: вызов уже закончен, и только потом соединение бросают.
    await expect.poll(() => readStoredMap(project, workId).messages.find((message) => message.text === 'lost reply')?.readBy['s-01'], POLL).toBeDefined();
    await expect.poll(() => waiters(), POLL).toBe(0);
    socket.destroy();
    await expect.poll(() => closes(), POLL).toBe(1);
    // Письмо прочитано, поэтому свежее ожидание его уже не увидело бы и висело до таймаута; сохранённый результат отвечает сразу.
    const retried = await post(body);
    expect(JSON.parse(textOf(retried))).toMatchObject({ state: 'message', messages: [{ text: 'lost reply' }] });
    expect(waiters()).toBe(0);
  });

  it('a call that does not take the signal survives a dropped connection: the retry joins the same run instead of repeating it', async () => {
    const { post, contextFor, standard, closes } = await boot();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // `list_roles` читает каталог ролей через подставную функцию: медленный вызов, который отмены не видит.
    const catalogReads = vi.fn();
    contextFor.mockImplementation(async (target, launch) => ({
      ...(await standard(target, launch)),
      roleCatalog: async () => {
        catalogReads();
        await gate;
        return { roles: [], diagnostics: [], partial: false };
      },
    }));
    const body = { op: 'call', launch: {}, name: 'list_roles', args: {}, callId: randomUUID() };
    const controller = new AbortController();
    const dropped = post(body, { signal: controller.signal }).catch(() => null);
    await vi.waitFor(() => expect(catalogReads).toHaveBeenCalledTimes(1), POLL.timeout);
    controller.abort();
    await dropped;
    await expect.poll(() => closes(), POLL).toBe(1);
    const retried = post(body);
    release();
    expect((await retried).ok).toBe(true);
    expect(catalogReads).toHaveBeenCalledTimes(1);
  });

  it('a client that left before the executor was ready does not start the call, and its retry runs', async () => {
    const { post, contextFor, standard, closes } = await boot();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    contextFor.mockImplementationOnce(async (target, launch) => {
      await gate;
      return standard(target, launch);
    });
    const body = waitCall();
    const controller = new AbortController();
    const left = post(body, { signal: controller.signal }).catch(() => null);
    await vi.waitFor(() => expect(contextFor).toHaveBeenCalledTimes(1), POLL.timeout);
    controller.abort();
    await left;
    await expect.poll(() => closes(), POLL).toBe(1);
    await updateMap(project, workId, (map, letters) => {
      letters.add({ roomId: null, from: 's-02', to: ['s-01'], text: 'wake up', kind: 'note' });
    });
    const retried = post(body);
    release();
    // Запись об отменённом `wait_for` под callId не осталась: повтор видит письмо, а не `running`.
    expect(JSON.parse(textOf(await retried))).toMatchObject({ state: 'message' });
  });

  it('a duplicate of a call that is still running joins the same run', async () => {
    const { post, waiters, notify } = await boot();
    const body = waitCall();
    const first = post(body);
    await expect.poll(() => waiters(), POLL).toBe(1);
    const second = post(body);
    // Второму хватает времени дойти до хоста; отдельное ожидание дало бы вторую подписку.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(waiters()).toBe(1);
    await updateMap(project, workId, (map, letters) => {
      letters.add({ roomId: null, from: 's-02', to: ['s-01'], text: 'both', kind: 'note' });
    });
    notify();
    const replies = await Promise.all([first, second]);
    expect(JSON.parse(textOf(replies[0] as Envelope))).toMatchObject({ state: 'message' });
    expect(textOf(replies[1] as Envelope)).toBe(textOf(replies[0] as Envelope));
  });

  // Спека rooms.mail 6.7: запись одних писем `works.onChange` не зовёт, и ожидающий агент просыпается по `onMail`.
  it('a wait_for on the inbox wakes on a letters-only write, with no works.changed', async () => {
    const { post, waiters, mailWaiters, notifyMail } = await boot({ pollMs: 600_000 });
    const pending = post(waitCall());
    await expect.poll(() => waiters(), POLL).toBe(1);
    expect(mailWaiters()).toBe(1);
    await updateMap(project, workId, (map, letters) => {
      letters.add({ roomId: null, from: 's-02', to: ['s-01'], text: 'by mail', kind: 'note' });
    });
    notifyMail();
    expect(JSON.parse(textOf(await pending))).toMatchObject({ state: 'message' });
    await expect.poll(() => waiters() + mailWaiters(), POLL).toBe(0);
  });

  it('a served tool list tells the host the session\'s MCP client is connected; a refused one does not', async () => {
    const listed: SessionRef[] = [];
    const { post, raw, ref, contextFor } = await boot({ onList: (from) => listed.push(from) });
    expect((await raw({ op: 'list', launch: {} }, { token: null })).status).toBe(401);
    contextFor.mockImplementationOnce(async () => {
      throw new Error('settings are unreadable');
    });
    await post({ op: 'list', launch: {} });
    expect(listed).toEqual([]);
    expect(toolNames(await post({ op: 'list', launch: {} }))).toContain('get_map');
    expect(listed).toEqual([ref]);
  });

  /** A list whose executor waits for `release`: the request is pending while the test revokes, closes or restarts. */
  async function pendingList(options: { generationOf?: (ref: SessionRef) => number | null } = {}) {
    const listed: Array<{ ref: SessionRef; generation: number | null }> = [];
    const booted = await boot({ ...options, onList: (from, generation) => listed.push({ ref: from, generation }) });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    booted.contextFor.mockImplementationOnce(async (target, launch) => {
      await gate;
      return booted.standard(target, launch);
    });
    return { ...booted, listed, release };
  }

  it('a list answered after the token was revoked is 401 and does not certify anyone (Qwen readiness)', async () => {
    const { raw, registry, ref, contextFor, listed, release } = await pendingList();
    const pending = raw({ op: 'list', launch: {} });
    await expect.poll(() => contextFor.mock.calls.length, POLL).toBe(1);
    registry.unregister(ref);
    // The restarted process gets its own token; the old request still must not count for it.
    registry.register(ref);
    release();
    expect((await pending).status).toBe(401);
    expect(listed).toEqual([]);
  });

  it('a list whose connection closed while it ran does not certify anyone', async () => {
    const { raw, contextFor, closes, listed, release } = await pendingList();
    const controller = new AbortController();
    const pending = raw({ op: 'list', launch: {} }, { signal: controller.signal }).catch(() => null);
    await expect.poll(() => contextFor.mock.calls.length, POLL).toBe(1);
    controller.abort();
    await pending;
    await expect.poll(() => closes(), POLL).toBe(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(listed).toEqual([]);
  });

  it('a served list reports the generation the request arrived in, not the one current when it was answered', async () => {
    let generation = 1;
    const { post, ref, contextFor, listed, release } = await pendingList({ generationOf: () => generation });
    const pending = post({ op: 'list', launch: {} });
    await expect.poll(() => contextFor.mock.calls.length, POLL).toBe(1);
    generation = 2;
    release();
    expect(toolNames(await pending)).toContain('get_map');
    expect(listed).toEqual([{ ref, generation: 1 }]);
  });

  it('answers a failure to build the executor with ok: false internal, and the next request builds it again', async () => {
    const { raw, post, contextFor } = await boot();
    contextFor.mockImplementationOnce(async () => {
      throw new Error('settings are unreadable');
    });
    const failed = await raw({ op: 'list', launch: {} });
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({ ok: false, error: { code: 'internal', message: 'settings are unreadable' } });
    expect(toolNames(await post({ op: 'list', launch: {} }))).toContain('get_map');
    expect(contextFor).toHaveBeenCalledTimes(2);
  });

  it('401 without a token, 413 past 1 MiB, 200 KB arguments pass', async () => {
    const { url, token, raw, post, contextFor } = await boot();
    expect((await raw({ op: 'list', launch: {} }, { token: null })).status).toBe(401);
    // 413 — по заявленной длине, до чтения тела (оно здесь вообще не отправляется) и до исполнителя.
    expect(await statusForDeclaredLength(url, token, AGENT_TOOLS_REQUEST_BYTES + 1)).toBe(413);
    expect(contextFor).not.toHaveBeenCalled();
    // Принято тело, а не ответ инструмента: `get_map` может отвергнуть лишний `pad`, но это `result` с `ok: true`.
    const big = await post({ op: 'call', launch: {}, name: 'get_map', args: { pad: 'x'.repeat(200_000) }, callId: randomUUID() });
    expect(big.ok).toBe(true);
  });

  it('413 for a body that outgrows the limit while streaming, with no Content-Length, and the tool does not run', async () => {
    const { url, token, contextFor } = await boot();
    const status = await new Promise<number>((resolve, reject) => {
      const target = new URL(url);
      const req = request(
        { host: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        // Хост оборвал соединение раньше, чем клиент дописал тело, — тоже отказ.
        if (error.code === 'EPIPE' || error.code === 'ECONNRESET') resolve(413);
        else reject(error);
      });
      for (let sent = 0; sent <= AGENT_TOOLS_REQUEST_BYTES; sent += 256 * 1024) req.write('x'.repeat(256 * 1024));
      req.end();
    });
    expect(status).toBe(413);
    expect(contextFor).not.toHaveBeenCalled();
  });

  it('401 for a revoked or foreign token', async () => {
    const { raw, registry, ref } = await boot();
    expect((await raw({ op: 'list', launch: {} }, { token: 'f'.repeat(64) })).status).toBe(401);
    registry.unregister(ref);
    expect((await raw({ op: 'list', launch: {} })).status).toBe(401);
  });

  it('logs a warn for each refusal of the route, with the reason and without the token or the request body', async () => {
    const { url, token, raw, contextFor, log } = await boot();
    const foreign = 'f'.repeat(64);
    // 401: чужой токен.
    expect((await raw({ op: 'list', launch: {} }, { token: foreign })).status).toBe(401);
    // 413: заявленная длина больше потолка.
    expect(await statusForDeclaredLength(url, token, AGENT_TOOLS_REQUEST_BYTES + 1)).toBe(413);
    // bad_request: в теле метка, которой в журнале быть не должно.
    await raw({ op: 'nope', launch: {}, marker: 'SECRET-BODY-MARKER' });
    // internal: сбой сборки исполнителя.
    contextFor.mockImplementationOnce(async () => {
      throw new Error('settings are unreadable');
    });
    await raw({ op: 'list', launch: {} });

    const scope = { projectPath: project, workId, sessionId: 's-01' };
    expect(log.warn.mock.calls).toEqual([
      ['agent tools: request refused', { status: 401, reason: expect.any(String) }],
      ['agent tools: request refused', { status: 413, reason: expect.any(String) }],
      ['agent tools: request refused', { code: 'bad_request', reason: 'op must be "list" or "call".', ...scope }],
      ['agent tools: request refused', { code: 'internal', reason: 'settings are unreadable', ...scope }],
    ]);
    const logged = JSON.stringify(log.warn.mock.calls);
    for (const secret of [foreign, token, 'SECRET-BODY-MARKER']) expect(logged).not.toContain(secret);
  });

  it('checks the token again before replying: a token revoked while the call ran gets 401, not the result', async () => {
    const { raw, registry, ref, waiters, notify } = await boot();
    const pending = raw(waitCall());
    await expect.poll(() => waiters(), POLL).toBe(1);
    registry.unregister(ref);
    await updateMap(project, workId, (map, letters) => {
      letters.add({ roomId: null, from: 's-02', to: ['s-01'], text: 'late', kind: 'note' });
    });
    notify();
    expect((await pending).status).toBe(401);
  });

  it('answers an unknown tool inside result with ok: true, never 404', async () => {
    const { raw } = await boot();
    for (const name of ['no_such_tool', 'browser_open', 'create_session']) {
      const response = await raw({ op: 'call', launch: {}, name, args: {}, callId: randomUUID() });
      expect(response.status, name).toBe(200);
      expect(await response.json(), name).toMatchObject({ ok: true, result: { isError: true } });
    }
  });

  it('answers a malformed request with ok: false bad_request over HTTP 200, never 404', async () => {
    const { raw } = await boot();
    const shapes: unknown[] = [
      '{not json',
      '[]',
      '{}',
      { op: 'nope', launch: {} },
      { op: 'list' },
      { op: 'list', launch: [] },
      { op: 'list', launch: { skillNavigator: 'yes' } },
      { op: 'call', launch: {}, args: {}, callId: 'x' },
      { op: 'call', launch: {}, name: '', args: {}, callId: 'x' },
      { op: 'call', launch: {}, name: 'get_map', args: [], callId: 'x' },
      { op: 'call', launch: {}, name: 'get_map', args: {} },
      { op: 'call', launch: {}, name: 'get_map', args: {}, callId: 'x'.repeat(500) },
      { op: 'call', launch: {}, name: 'get_map', args: {}, callId: 'x', meta: 'm' },
    ];
    for (const body of shapes) {
      const response = await raw(body);
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(await response.json(), JSON.stringify(body)).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    }
  });

  it('takes the session scope from the token: a launch naming another session, project or channel changes nothing', async () => {
    const { post } = await boot();
    const hostile = {
      sessionId: 's-02',
      projectPath: '/somewhere/else',
      workId: 'w-9999',
      workDir: '/tmp',
      channel: true,
      agent: { url: 'http://127.0.0.1:1/agent/browser', token: 'a'.repeat(64) },
    };
    const reply = await post({ op: 'call', launch: hostile, name: 'send_message', args: { to: 's-02', text: 'scoped' }, callId: randomUUID() });
    expect(reply.ok).toBe(true);
    expect((readStoredMap(project, workId)).messages.at(-1)).toMatchObject({ from: 's-01', to: ['s-02'], text: 'scoped' });
  });

  it('keeps one executor per session while the launch is unchanged and builds a new one for a new launch', async () => {
    const { post, contextFor } = await boot();
    const list = (launch: ToolLaunch) => post({ op: 'list', launch });
    // Три первых запроса идут вместе: исполнитель создаётся один раз.
    const replies = await Promise.all([list({ skillNavigator: true }), list({ skillNavigator: true }), list({ skillNavigator: true })]);
    for (const reply of replies) expect(toolNames(reply)).toContain('find_skill');
    expect(contextFor).toHaveBeenCalledTimes(1);
    expect(contextFor).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 's-01' }), { skillNavigator: true });
    expect(toolNames(await list({}))).not.toContain('find_skill');
    expect(contextFor).toHaveBeenCalledTimes(2);
  });

  it('keeps the call memory per session: the same callId from another session runs on its own', async () => {
    const { post, registry, ref } = await boot();
    const other = registry.register({ ...ref, sessionId: 's-02' });
    const callId = randomUUID();
    await post(sendCall('from one', callId));
    await post({ op: 'call', launch: {}, name: 'send_message', args: { to: 's-01', text: 'from two' }, callId }, { token: other });
    expect((readStoredMap(project, workId)).messages.map((message) => [message.from, message.text])).toEqual([
      ['s-01', 'from one'],
      ['s-02', 'from two'],
    ]);
  });

  it('forget drops the session executor and its replay memory', async () => {
    const { post, endpoint, ref, contextFor, providerRows } = await boot();
    const body = getMapCall();
    await post(body);
    await post(body);
    expect(providerRows).toHaveBeenCalledTimes(1);
    endpoint.forget(ref);
    await post(body);
    expect(providerRows).toHaveBeenCalledTimes(2);
    expect(contextFor).toHaveBeenCalledTimes(2);
  });

  it('remembers a finished call for 10 minutes, counted from the moment it finished', async () => {
    let clock = 1_700_000_000_000;
    const { post, providerRows } = await boot({ now: () => clock });
    const body = getMapCall();
    await post(body);
    clock += CALL_REPLAY_TTL_MS - 1;
    await post(body);
    expect(providerRows).toHaveBeenCalledTimes(1);
    clock += 2;
    await post(body);
    expect(providerRows).toHaveBeenCalledTimes(2);
  });

  it(`remembers at most ${CALL_REPLAY_LIMIT} calls per session: the oldest is forgotten first`, async () => {
    const { post, providerRows } = await boot();
    const first = randomUUID();
    await post(getMapCall(first));
    const later = Array.from({ length: CALL_REPLAY_LIMIT }, () => randomUUID());
    for (const callId of later) await post(getMapCall(callId));
    expect(providerRows).toHaveBeenCalledTimes(CALL_REPLAY_LIMIT + 1);
    await post(getMapCall(later.at(-1)));
    expect(providerRows).toHaveBeenCalledTimes(CALL_REPLAY_LIMIT + 1);
    await post(getMapCall(first));
    expect(providerRows).toHaveBeenCalledTimes(CALL_REPLAY_LIMIT + 2);
  });
});

describe('маршрут /agent/tools и настоящий удалённый исполнитель из core (спека хранилища 6.3, 6.4)', () => {
  async function runnerOf(launch: ToolLaunch = {}) {
    const booted = await boot();
    const agent = { url: new URL('/agent/browser', booted.url).href, token: booted.token };
    return { ...booted, runner: createRemoteToolRunner(agent, launch) };
  }

  it('list and call go through the host: the map is written by the host process', async () => {
    const { runner } = await runnerOf();
    const names = (await runner.list()).map((tool) => tool.name);
    expect(names).toContain('get_map');
    const result = await runner.call('send_message', { to: 's-02', text: 'via runner' }, undefined);
    expect(result.isError).not.toBe(true);
    expect((readStoredMap(project, workId)).messages.at(-1)).toMatchObject({ from: 's-01', to: ['s-02'], text: 'via runner' });
  });

  it('a tool error and an unknown tool come back as tool results, not as route failures', async () => {
    const { runner } = await runnerOf();
    expect(await runner.call('send_message', { to: 's-99', text: 'nobody' }, undefined)).toMatchObject({ isError: true });
    expect(await runner.call('no_such_tool', {}, undefined)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('unknown tool') }] });
  });

  it("the caller's cancel closes the connection and the host ends the wait", async () => {
    const { runner, waiters } = await runnerOf();
    const controller = new AbortController();
    const pending = runner.call('wait_for', { target: 'inbox', timeoutSec: 600 }, undefined, controller.signal);
    await expect.poll(() => waiters(), POLL).toBe(1);
    controller.abort();
    expect(await pending).toMatchObject({ isError: true });
    await expect.poll(() => waiters(), POLL).toBe(0);
  });
});

describe('задачи проекта в базе', () => {
  const FILES = ['backlog.md', 'board.json', 'backlog-suggestions.json'];
  const files = () => Promise.all(FILES.map((name) => readFile(path.join(project, '.parley', name), 'utf8').catch(() => null)));
  /** Карточка в файле и другая — в базе: по названию видно, откуда отвечает инструмент. */
  async function stored() {
    // Файл пишется руками: штатное добавление заняло бы номер b-001 в журнале проекта.
    await writeFile(path.join(project, '.parley', 'backlog.md'), '- [ ] In the file <!-- b-001 -->\n');
    const { id } = await openTaskProject(workDb(), project);
    workDb().prepare("UPDATE task_projects SET mode = 'db', generation = generation + 1 WHERE id = ?").run(id);
    const { task } = await createTask(workDb(), { projectId: id, commandId: randomUUID(), actor: TASK_HUMAN, generation: 1 }, { title: 'In the database', description: 'Needle' });
    const backlog = () => readTaskBacklog(workDb(), id);
    return { id, task, backlog, before: await files() };
  }
  const call = (name: string, args: object = {}, callId: string = randomUUID(), launch: ToolLaunch = {}) => ({ op: 'call', launch, name, args, callId });
  const json = (envelope: Envelope) => JSON.parse(textOf(envelope)) as Record<string, unknown>;

  it('backlog_list читает базу с прежними фильтрами, поиск по истории тоже', async () => {
    const { before } = await stored();
    const { post } = await boot();
    const titles = async (args: object) => (json(await post(call('backlog_list', args)))['items'] as { title: string }[]).map((row) => row.title);
    expect(await titles({})).toEqual(['In the database']);
    expect(await titles({ text: 'needle' })).toEqual(['In the database']);
    expect(await titles({ filter: 'taken' })).toEqual([]);
    await post(call('backlog_take', { id: 'b-001' }));
    expect(await titles({ filter: 'taken' })).toEqual(['In the database']);
    expect(await titles({ filter: 'done' })).toEqual([]);
    expect(json(await post(call('backlog_list', { filter: 'all' })))).toMatchObject({ rule: 'problems', suggestions: [] });
    expect(textOf(await post(call('search_history', { query: 'needle', scope: 'backlog' })))).toContain('In the database');
    expect(await files()).toEqual(before);
  });

  it('предложение несёт автора из токена; повтор вызова вне кэша хоста не создаёт ни второй карточки, ни второй строки в ленте', async () => {
    const { backlog, before } = await stored();
    await updateMap(project, workId, (map) => { addRoom(map, { creator: HUMAN, title: 'Room', lead: 's-01', members: ['s-01', 's-02'] }); });
    let clock = 0;
    const { post, endpoint, ref } = await boot({ now: () => clock });
    const suggest = call('backlog_suggest', { kind: 'bug', title: 'Regression', why: 'Seen' });
    const first = json(await post(suggest));
    expect(first).toMatchObject({ message: 'added: b-002' });
    clock += CALL_REPLAY_TTL_MS;
    expect(json(await post(suggest))).toEqual(first);
    endpoint.forget(ref);
    expect(json(await post(suggest))).toEqual(first);
    expect(backlog().items.map((row) => [row.id, row.by])).toEqual([['b-001', undefined], ['b-002', 's-01']]);
    expect(readStoredMap(project, workId).messages.filter((row) => row.text.includes('added to the backlog'))).toHaveLength(1);
    expect(textOf(await post(call('backlog_suggest', { kind: 'bug', title: 'Spoof', why: 'Seen', sessionId: 's-02' })))).toContain('backlog-invalid');
    expect(await files()).toEqual(before);
  });

  it('взятие: свой повтор тих, чужая карточка называет владельца, старый повтор не забирает возвращённую', async () => {
    const { id, task, backlog, before } = await stored();
    const { post, registry, endpoint, ref } = await boot();
    const take = call('backlog_take', { id: 'b-001' });
    expect(json(await post(take))).toEqual({ message: 'taken: b-001', id: 'b-001' });
    expect(json(await post(call('backlog_take', { id: 'b-001' })))).toEqual({ message: 'taken: b-001', id: 'b-001' });
    const other = registry.register({ ...ref, sessionId: 's-02' });
    expect(textOf(await post(call('backlog_take', { id: 'b-001' }), { token: other }))).toBe(`Backlog operation failed (task-conflict, held by ${workId}/s-01).`);
    expect(textOf(await post(call('backlog_take', { id: 'b-099' })))).toBe('Backlog operation failed (task-not-found).');

    await releaseTask(workDb(), { projectId: id, commandId: randomUUID(), actor: TASK_HUMAN, generation: 1 }, readOpenRun(workDb(), task.id)!);
    endpoint.forget(ref);
    expect(json(await post(take))).toMatchObject({ id: 'b-001' });
    expect(backlog().items[0]).toMatchObject({ state: 'backlog' });
    expect(backlog().items[0]).not.toHaveProperty('taken');
    expect(await files()).toEqual(before);
  });

  it('report(done) сдаёт карточку в Review и хранит её отчёт; повтор вызова второй сдачи и второго снимка не пишет', async () => {
    const { backlog, before } = await stored();
    const { post, endpoint, ref } = await boot();
    await post(call('backlog_take', { id: 'b-001' }));
    expect(json(await post(call('report', { status: 'done', summary: 'No cards' })))['backlogHint']).toContain('b-001');
    const done = call('report', { status: 'done', summary: 'Fixed', backlog: ['b-001', 'b-099'] });
    const answer = json(await post(done));
    expect(answer['backlog']).toEqual({ review: ['b-001'], skipped: [{ id: 'b-099', reason: 'missing' }] });
    endpoint.forget(ref);
    expect(json(await post(done))['backlog']).toEqual(answer['backlog']);
    const [item] = backlog().items;
    expect(item).toMatchObject({ state: 'review', taken: `${workId}/s-01` });
    expect(readStoredMap(project, workId).sessions[0]!.boardReports).toEqual([{ cardIds: ['b-001'], reviewAt: item!.review, summary: 'Fixed', artifacts: [] }]);
    expect(json(await post(call('report', { status: 'done', summary: 'Later' })))).not.toHaveProperty('backlogHint');
    expect(await files()).toEqual(before);
  });

  it('report без хоста сохраняет итог, а карточку пропускает с причиной', async () => {
    const { backlog, before } = await stored();
    const local = createToolRunner({ projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId: 's-01', channel: false });
    const { version } = backlog();
    const answer = await local.call('report', { status: 'done', summary: 'Result', backlog: ['b-001'] }, undefined);
    expect(JSON.stringify(answer)).toContain('host-required');
    expect(readStoredMap(project, workId).sessions[0]).toMatchObject({ summary: 'Result', result: 'done' });
    expect(backlog().version).toBe(version);
    expect(await files()).toEqual(before);
  });

  it('процесс прежнего агента и закрытая сессия не пишут', async () => {
    const { backlog } = await stored();
    const { post } = await boot();
    await updateMap(project, workId, (map) => { map.sessions[0]!.agentRevision = 'new'; });
    expect(textOf(await post(call('backlog_take', { id: 'b-001' }, randomUUID(), { agentRevision: 'old' })))).toContain('another agent');
    await updateMap(project, workId, (map) => { map.sessions[0]!.lifecycle = 'closed'; });
    expect(textOf(await post(call('backlog_take', { id: 'b-001' }, randomUUID(), { agentRevision: 'new' })))).toContain('live launched session');
    expect(backlog().items).toMatchObject([{ state: 'backlog' }]);
  });

  it('хост без маршрута (404) или недоступен: ни файлы, ни база не меняются, список читается', async () => {
    const { backlog, before } = await stored();
    const local = createToolRunner({ projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId: 's-01', channel: false });
    const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/agent/browser`;
    const version = backlog().version;
    const old = createRemoteToolRunner({ url, token: 'token' }, {}, { fallback: local });
    for (const [name, args] of [['backlog_take', { id: 'b-001' }], ['backlog_suggest', { kind: 'bug', title: 'Late', why: 'Seen' }]] as const) {
      expect(await old.call(name, args, undefined)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('only through the Parley host') }] });
    }
    expect(JSON.stringify(await old.call('backlog_list', {}, undefined))).toContain('In the database');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const dead = createRemoteToolRunner({ url, token: 'token' }, {}, { fallback: local, retryBudgetMs: 0 });
    expect(await dead.call('backlog_take', { id: 'b-001' }, undefined)).toMatchObject({ isError: true, content: [{ text: HOST_NOT_RESPONDING }] });
    expect(backlog().version).toBe(version);
    expect(await files()).toEqual(before);
  });
});

describe('host-local attempts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('checks current registration in the existing token registry, including revocation and scope', () => {
    const registry = createBrowserEndpoint({ log: { info() {}, warn() {}, error() {} }, clients: () => [], roomsOf: () => [] });
    const ref: SessionRef = { projectPath: project, workId, sessionId: 's-01' };
    expect(registry.isRegistered(ref)).toBe(false);
    registry.register(ref);
    expect(registry.isRegistered({ ...ref })).toBe(true);
    for (const other of [{ ...ref, sessionId: 's-02' }, { ...ref, workId: 'w-9999' }, { ...ref, projectPath: '/elsewhere' }]) {
      expect(registry.isRegistered(other)).toBe(false);
    }
    registry.register(ref);
    expect(registry.isRegistered(ref)).toBe(true);
    registry.unregister(ref);
    expect(registry.isRegistered(ref)).toBe(false);
  });

  it('runs forwarded proposal, hashless submit and status through the host context without an HTTP loop', async () => {
    const git = async (...args: string[]) => (await promisify(execFile)('git', ['-c', 'core.fsmonitor=false', '-C', project, ...args])).stdout.trim();
    await git('init', '-b', 'main');
    await writeFile(path.join(project, 'test.js'), 'console.log("pass");\n');
    await git('add', 'test.js');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Initial attempts fixture');
    await updateMap(project, workId, map => { addRoom(map, { creator: HUMAN, title: 'Autonomous', mode: 'autonomous', lead: 's-01', members: ['s-01', 's-02'] }); });
    const log = { info() {}, warn() {}, error() {} };
    const registry = createBrowserEndpoint({ log, clients: () => [], roomsOf: () => [] });
    const ref = (sessionId: string): SessionRef => ({ projectPath: project, workId, sessionId });
    const tokens = { 's-01': registry.register(ref('s-01')), 's-02': registry.register(ref('s-02')) };
    const submit = vi.fn(async () => ({ ok: true as const, result: { receipt: { id: 'rc-internal' } } }));
    const attemptsEndpoint = createAttemptsEndpoint({ authenticate: req => registry.authenticate(req), engine: { submit, verify: async () => ({ ok: true, result: { recorded: true } }) } });
    const perform = vi.spyOn(attemptsEndpoint, 'perform');
    const endpoint = createToolsEndpoint({
      log, authenticate: req => registry.authenticate(req),
      contextFor: (target, launch) => hostToolContext(target, launch, {
        providerRows: async () => [], onWorksChange: () => () => {},
        attempts: (scope, request) => attemptsEndpoint.perform(scope, request, () => registry.isRegistered(scope)),
      }),
    });
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    const call = (name: string, args: Record<string, unknown>, session: keyof typeof tokens = 's-01') => new Promise<unknown>((resolve, reject) => {
      const data = Buffer.from(JSON.stringify({ op: 'call', name, args, callId: randomUUID(), launch: {} }));
      const req = Object.assign(Readable.from([data]), { method: 'POST', headers: { authorization: `Bearer ${tokens[session]}`, 'content-length': String(data.length) } });
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false, destroyed: false,
        writeHead(status: number) { if (status !== 200) reject(new Error(`HTTP ${status}`)); },
        end(text: string) {
          this.writableEnded = true;
          const body = JSON.parse(text) as { ok: boolean; result?: { isError?: boolean; content: { text: string }[] } };
          if (!body.ok || body.result?.isError) reject(new Error(text));
          else resolve(JSON.parse(body.result!.content[0]!.text));
        },
      });
      req.on('error', reject);
      endpoint.handle(req as IncomingMessage, res as unknown as ServerResponse);
    });
    const plan = {
      mode: 'autonomous', goal: 'Host-owned handoff',
      items: [{ id: 1, title: 'Change', owner: ENGINE, verifier: ENGINE, scope: 'src', criteria: ['Works'] }],
      autonomous: {
        budget: { attemptsPerItem: 3, repairWaves: 4, minutesPerAttempt: 30, sessions: 10, concurrent: 2 },
        checks: [{ id: 'test', item: 1, argv: ['node', 'test.js'], cwd: '.', env: {}, inputs: ['test.js'], timeoutMs: 1000 }],
        coverage: { 1: { 0: ['test'] } },
      },
    };
    const proposed = await call('propose_decision', { room: 'r-01', text: 'Implement', plan });
    expect(proposed).toEqual({ proposalId: 'p-01', rev: 0 });
    expect(perform.mock.calls[0]![0]).toEqual(ref('s-01'));
    expect(perform.mock.calls[0]![1]).toMatchObject({ action: 'propose-plan', roomId: 'r-01' });
    await updateMap(project, workId, (map, letters) => {
      const proposal = map.rooms[0]!.proposal!;
      resolveProposal(map, letters, 'r-01', proposal.id, 'accept', { rev: proposal.rev, planId: proposal.plan!.id, planRev: proposal.plan!.rev });
      const accepted = map.plans![0]!;
      accepted.autonomous!.attempts.push({
        id: 'at-0001', item: 1, n: 1, planRev: accepted.rev, criteriaVersion: 1, worker: 's-02', verifier: null,
        branch: 'attempt', baseSha: accepted.autonomous!.integration.baseSha, sha: null, tree: null, submissionKey: null,
        status: 'running', manifest: null, receipt: null, checks: [], failureSignature: null, startedAt: new Date().toISOString(), endedAt: null, log: [],
      });
    });
    const manifest = { version: 1, criteriaVersion: 1, dependsOn: [], coverage: 'covered', scope: 'src', facts: ['Works'], hypotheses: [], notFound: [], gaps: [], text: 'Done', artifacts: [], submittedAt: new Date().toISOString() };
    const received = await call('attempt_submit', { attemptId: 'at-0001', manifest }, 's-02');
    expect(received).toMatchObject({ receipt: { id: 'rc-internal' }, submissionKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(perform.mock.calls[1]![0]).toEqual(ref('s-02'));
    expect(submit).toHaveBeenCalledWith(ref('s-02'), expect.any(String), expect.any(Number), expect.objectContaining({ action: 'submit', manifest: expect.objectContaining({ hash: expect.any(String) }) }));
    expect(await call('attempt_status', {})).toMatchObject({ attempts: [{ id: 'at-0001' }] });
    expect(perform).toHaveBeenCalledTimes(2); // Status remains a host-owned map read.
    expect(fetch).not.toHaveBeenCalled();
    registry.unregister(ref('s-02'));
    expect(await attemptsEndpoint.perform(ref('s-02'), { action: 'submit', attemptId: 'at-0001', manifest }, () => registry.isRegistered(ref('s-02')))).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe('hostToolContext', () => {
  const scope = (): SessionRef => ({ projectPath: project, workId, sessionId: 's-01' });
  const noRows = async (): Promise<ProviderRow[]> => [];

  it('binds an optional attempts channel to the trusted session and forwards its signal', async () => {
    const attempts = vi.fn(async () => ({ ok: true, result: {} }));
    const context = await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {}, attempts });
    const signal = new AbortController().signal;
    const request = { action: 'verify' as const, attemptId: 'at-0001', sha: 'a'.repeat(40), criterion: 0, verdict: 'pass' as const, note: 'Checked' };
    await expect(context.attempts!(request, signal)).resolves.toEqual({ ok: true, result: {} });
    expect(attempts).toHaveBeenCalledWith(scope(), request, signal);
    expect(context).not.toHaveProperty('agent');
    expect(await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {} })).not.toHaveProperty('attempts');
  });

  it('names the trusted session when foreign text was delivered to it', async () => {
    const lettersDelivered = vi.fn();
    const context = await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {}, lettersDelivered });
    context.lettersDelivered!();
    expect(lettersDelivered).toHaveBeenCalledWith(scope(), undefined);
  });

  it('builds the context of the host-side executor from the token scope, with no agent channel', async () => {
    const onWorksChange = vi.fn(() => () => {});
    const context = await hostToolContext(scope(), { skillNavigator: true }, { providerRows: noRows, onWorksChange });
    expect(context).toMatchObject({
      projectPath: project,
      workId,
      workDir: workPaths(project, workId).dir,
      sessionId: 's-01',
      channel: false,
      skillNavigator: true,
      messageRate: DEFAULT_CONFIG.messageRate,
      worktreeRoot: DEFAULT_CONFIG.worktreeRoot,
    });
    expect('agent' in context).toBe(false);
    expect(context.mapChanges).toBe(onWorksChange);
  });

  it('capacity from the deps answers with the machine numbers and the activity of the session, bound to the token scope', async () => {
    const facts = {
      machine: { live: 3, limit: 4, queued: 0, pressure: 'normal' as const, swapGb: null, sleepMinutes: 60 },
      activity: { subagents: 1, background: ['shell'] },
    };
    const capacity = vi.fn(async () => facts);
    const context = await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {}, capacity });
    await expect(context.capacity?.()).resolves.toBe(facts);
    expect(capacity).toHaveBeenCalledWith(scope());
  });

  it('has no capacity field without deps.capacity', async () => {
    const context = await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {} });
    expect('capacity' in context).toBe(false);
  });

  it('turns a failing provider source into null rows', async () => {
    const failing = async (): Promise<ProviderRow[]> => {
      throw new Error('the host is still starting');
    };
    const context = await hostToolContext(scope(), {}, { providerRows: failing, onWorksChange: () => () => {} });
    await expect(context.providerRows?.(new AbortController().signal)).resolves.toBeNull();
  });

  it('serves the rows of the provider source as they are', async () => {
    const rows: ProviderRow[] = [{ id: 'claude', label: 'Claude Code', family: 'claude', available: true, needs: null, models: null, effort: true, limits: null }];
    const context = await hostToolContext(scope(), {}, { providerRows: async () => rows, onWorksChange: () => () => {} });
    await expect(context.providerRows?.(new AbortController().signal)).resolves.toEqual(rows);
  });

  it('puts the given role catalog into the context, and has none of its own when none is given', async () => {
    const roleCatalog = vi.fn(async () => buildRoleCatalog());
    const shared = await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {}, roleCatalog });
    expect(shared.roleCatalog).toBe(roleCatalog);
    const own = await hostToolContext(scope(), {}, { providerRows: noRows, onWorksChange: () => () => {} });
    expect('roleCatalog' in own).toBe(false);
  });

  describe('turn boundary for an abandoned wait_for', () => {
    const since = Date.parse('2026-10-27T10:00:00.000Z');
    /** Живая активность, которую тест подменяет между вопросами; `undefined` — сессии службе активности не известны. */
    let live: { activity: { turnBoundaryAt: string | null } } | undefined;
    const boundaryAt = (turnBoundaryAt: string | null) => {
      live = { activity: { turnBoundaryAt } };
    };
    /** Служба работ поверх настоящей карты: сессии `s-03` (codex) и `s-02` (claude); неизвестной работы, как у службы, нет. */
    const works = {
      entry: (projectPath: string, id: string) => (id === workId ? { projectPath, map: readStoredMap(projectPath, id) } : undefined),
    };
    /** Источник хоста поверх неё и подменяемой живой активности. */
    const source = () => turnBoundarySource(works, { get: () => live as ReturnType<ActivityService['get']> });
    const ofSession = (sessionId: string): SessionRef => ({ projectPath: project, workId, sessionId });

    beforeEach(async () => {
      live = undefined;
      await updateMap(project, workId, (map) => {
        addSession(map, { provider: 'codex', label: 'three', task: 'third' });
      });
    });

    it('a codex session gets a predicate that is true only for a boundary after the call start, read at ask time', async () => {
      const context = await hostToolContext(ofSession('s-03'), {}, { providerRows: noRows, onWorksChange: () => () => {}, turnBoundary: source() });
      expect(context.turnBoundarySince).toBeTypeOf('function');

      // No live activity, no boundary, a boundary before or exactly at the call start, an unparsable one: the call is alive.
      expect(context.turnBoundarySince?.(since)).toBe(false);
      boundaryAt(null);
      expect(context.turnBoundarySince?.(since)).toBe(false);
      boundaryAt('2026-10-27T09:59:59.999Z');
      expect(context.turnBoundarySince?.(since)).toBe(false);
      boundaryAt('2026-10-27T10:00:00.000Z');
      expect(context.turnBoundarySince?.(since)).toBe(false);
      boundaryAt('not a date');
      expect(context.turnBoundarySince?.(since)).toBe(false);
      // A boundary after the call start: the call is abandoned.
      boundaryAt('2026-10-27T10:00:00.001Z');
      expect(context.turnBoundarySince?.(since)).toBe(true);
    });

    it('a claude session, or one the map does not know, gets no predicate even with a boundary in its activity', async () => {
      boundaryAt('2026-10-27T10:00:00.001Z');
      const claude = await hostToolContext(ofSession('s-02'), {}, { providerRows: noRows, onWorksChange: () => () => {}, turnBoundary: source() });
      expect('turnBoundarySince' in claude).toBe(false);
      const unknown = await hostToolContext(ofSession('s-99'), {}, { providerRows: noRows, onWorksChange: () => () => {}, turnBoundary: source() });
      expect('turnBoundarySince' in unknown).toBe(false);
    });

    it('has no predicate without a turn boundary source, whatever the provider', async () => {
      const context = await hostToolContext(ofSession('s-03'), {}, { providerRows: noRows, onWorksChange: () => () => {} });
      expect('turnBoundarySince' in context).toBe(false);
    });

    it('the host source reads the provider from the work map and passes the activity service answer through', () => {
      const asked: SessionRef[] = [];
      const answer = { activity: { turnBoundaryAt: '2026-10-27T10:00:00.001Z' } };
      const wired = turnBoundarySource(works, {
        get: (ref) => {
          asked.push(ref);
          return answer as unknown as ReturnType<ActivityService['get']>;
        },
      });
      expect(wired.provider(ofSession('s-03'))).toBe('codex');
      expect(wired.provider(ofSession('s-02'))).toBe('claude');
      expect(wired.provider(ofSession('s-99'))).toBeUndefined();
      expect(wired.provider({ projectPath: project, workId: 'w-9999', sessionId: 's-03' })).toBeUndefined();
      expect(wired.activity(ofSession('s-03'))).toBe(answer);
      expect(asked).toEqual([ofSession('s-03')]);
    });
  });

  it('lets the token scope win over a launch that names scope fields', async () => {
    const dirty = { sessionId: 's-02', projectPath: '/elsewhere', workId: 'w-9999', channel: true } as ToolLaunch;
    const context = await hostToolContext(scope(), dirty, { providerRows: noRows, onWorksChange: () => () => {} });
    expect(context).toMatchObject({ sessionId: 's-01', projectPath: project, workId, channel: false });
  });
});
