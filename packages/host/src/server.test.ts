import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoleChoiceError, addRoom, addSession, createWork, listTrust, parleyHome, readMap, trustKey, updateMap, workDb, workPaths } from '@parley/core';
import {
  ASSISTANT_ACTIONS_FEATURE,
  BROWSER_AGENT_FEATURE,
  COMPACT_WORKS_FEATURE,
  METHODS,
  guestOwnerMethodSchemas,
  linkOwnerMethodSchemas,
  NOTIFICATIONS,
  PROTOCOL_VERSION,
  ROOMS_MAIL_FEATURE,
  BOARD_DISPATCH_FEATURE,
  WORKS_SYNC_FEATURE,
  encodeLine,
} from '@parley/protocol';
import { REMOTE_EVENTS, REMOTE_METHODS, REMOTE_POLICY_FEATURE } from '@parley/protocol/remote';
import type { SessionRef } from '@parley/protocol';
import { connectRaw, hello, removeHome, tempHome, waitClosed, waitConnected } from '../test/helpers.js';
import type { RawMessage, TestClient } from '../test/helpers.js';
import { startHost } from './host.js';
import type { RunningHost } from './host.js';
import { hostPaths } from './paths.js';
import { createHostServer, SLOW_REQUEST_MS } from './server.js';
import { HostError } from './errors.js';
import type { HostContext } from './context.js';
import type { Client } from './client.js';
import { GUEST_OWNER_METHODS } from './methods/guest.js';

let hosts: RunningHost[] = [];
let homes: string[] = [];
let projects: string[] = [];

async function boot(options: Parameters<typeof startHost>[0] = {}): Promise<{
  running: RunningHost;
  token: string;
  home: string;
}> {
  const home = await tempHome();
  homes.push(home);
  const running = await startHost({ home, ...options });
  hosts.push(running);
  const token = await readFile(hostPaths(home).token, 'utf8');
  return { running, token, home };
}

afterEach(async () => {
  await Promise.all(hosts.map((h) => h.context.shutdown('test-cleanup').catch(() => {})));
  hosts = [];
  await Promise.all(homes.map((home) => removeHome(home)));
  homes = [];
  await Promise.all(projects.map((dir) => rm(dir, { recursive: true, force: true })));
  projects = [];
});

describe('рукопожатие', () => {
  it('чужой токен — unauthorized, соединение закрыто', async () => {
    const { home } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    const response = await hello(client, 'не-тот-токен');
    expect(response.error).toMatchObject({ code: 'unauthorized', message: 'invalid token' });
    await waitClosed(client.socket);
  });

  it('hello.features содержит feed-codex', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    const response = await hello(client, token);
    expect((response.result as { features: string[] }).features).toContain('feed-codex');
    client.close();
  });

  it('local Desktop negotiates the guest feature with owner methods', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    try {
      const response = await hello(client, token, { client: 'desktop', features: ['guest-sessions-v1'] });
      expect(response.result).toMatchObject({ features: expect.arrayContaining(['guest-sessions-v1']),
        methods: expect.arrayContaining([...GUEST_OWNER_METHODS]) });
      // Guest sessions gave way to session links: the rest is neither offered nor served.
      const { methods } = response.result as { methods: string[] };
      for (const method of Object.keys(guestOwnerMethodSchemas).filter(name => !GUEST_OWNER_METHODS.includes(name))) {
        expect(methods).not.toContain(method);
        client.send({ id: 2, method, params: {} });
        expect((await client.next()).error).toMatchObject({ code: 'unknown_method' });
      }
      expect(methods).not.toContain('guest.sessions.create');
    } finally { client.close(); }
  });

  it('hello.features contains feed-opencode (the OpenCode Chat gate)', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    const response = await hello(client, token);
    expect((response.result as { features: string[] }).features).toContain('feed-opencode');
    client.close();
  });

  it('hello.features содержит rooms-mail', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    const response = await hello(client, token);
    expect((response.result as { features: string[] }).features).toContain('rooms-mail');
    client.close();
  });

  it('protocol: 999 — protocol_mismatch с версией хоста и liveSessions: 0', async () => {
    const { home, token } = await boot({ version: '9.9.9' });
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    const response = await hello(client, token, { protocol: 999 });
    expect(response.error?.code).toBe('protocol_mismatch');
    expect(response.error?.message).toBe(`host speaks protocol ${PROTOCOL_VERSION}, client sent 999`);
    expect(response.error?.data).toMatchObject({ hostVersion: '9.9.9', liveSessions: 0 });
    await waitClosed(client.socket);
  });

  it('запрос до hello — unauthorized', async () => {
    const { home } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    client.send({ id: 1, method: 'host.info', params: {} });
    const response = await client.next();
    expect(response.error).toMatchObject({ code: 'unauthorized', message: 'the first message must be hello' });
    await waitClosed(client.socket);
  });

  it('нет hello за helloTimeoutMs — соединение закрывается', async () => {
    const { home } = await boot({ helloTimeoutMs: 100 });
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    await waitClosed(client.socket, 1000);
  });

  async function badFrameLogLines(home: string): Promise<string[]> {
    const text = await readFile(hostPaths(home).log, 'utf8');
    return text.split('\n').filter((line) => line.includes('bad frame from client'));
  }

  it('битая строка закрывает только это соединение, хост отвечает другим', async () => {
    const { home, token } = await boot();
    const broken = connectRaw(hostPaths(home).socket);
    const healthy = connectRaw(hostPaths(home).socket);
    await waitConnected(broken.socket);
    await waitConnected(healthy.socket);
    await hello(broken, token);
    await hello(healthy, token);

    broken.socket.write('garbage\n');
    await waitClosed(broken.socket);

    healthy.send({ id: 400, method: 'host.info', params: {} });
    expect((await healthy.next()).id).toBe(400);
    const lines = await badFrameLogLines(home);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ level: 'warn', client: 'test', kind: 'bad-json' });
    expect(await readFile(hostPaths(home).log, 'utf8')).not.toContain('garbage');
    healthy.close();
  });

  it('битая строка до hello тоже закрывает соединение', async () => {
    const { home, token } = await boot();
    const broken = connectRaw(hostPaths(home).socket);
    await waitConnected(broken.socket);

    broken.socket.write('garbage\n');
    await waitClosed(broken.socket);

    const healthy = connectRaw(hostPaths(home).socket);
    await waitConnected(healthy.socket);
    await hello(healthy, token);
    healthy.send({ id: 401, method: 'host.info', params: {} });
    expect((await healthy.next()).id).toBe(401);
    const lines = await badFrameLogLines(home);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ client: 'before-hello', kind: 'bad-json' });
    healthy.close();
  });

  it('валидный кадр и битая строка одним write: кадр не исполняется, соединение закрыто, хост жив', async () => {
    const { home, token } = await boot();
    const broken = connectRaw(hostPaths(home).socket);
    const healthy = connectRaw(hostPaths(home).socket);
    await waitConnected(broken.socket);
    await waitConnected(healthy.socket);
    await hello(broken, token);
    await hello(healthy, token);

    let received = 0;
    broken.socket.on('data', () => {
      received += 1;
    });
    broken.socket.write(`${JSON.stringify({ id: 402, method: 'host.info', params: {} })}\ngarbage\n`);
    await waitClosed(broken.socket);
    expect(received).toBe(0);

    healthy.send({ id: 403, method: 'host.info', params: {} });
    expect((await healthy.next()).id).toBe(403);
    healthy.close();
  });
});

describe('методы куска 1.3', () => {
  it('host.info считает клиентов', async () => {
    const { home, token } = await boot();

    const clientA = connectRaw(hostPaths(home).socket);
    await waitConnected(clientA.socket);
    await hello(clientA, token, { client: 'a' });

    const clientB = connectRaw(hostPaths(home).socket);
    await waitConnected(clientB.socket);
    await hello(clientB, token, { client: 'b' });

    clientA.send({ id: 100, method: 'host.info', params: {} });
    const response = await clientA.next();
    expect(response.result).toMatchObject({ clients: 2, liveSessions: 0 });

    clientA.close();
    clientB.close();
  });

  it('host.shutdown отвечает и следом удаляет сокет, токен и pid', async () => {
    const { home, token, running } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    await hello(client, token);

    client.send({ id: 200, method: 'host.shutdown', params: {} });
    const response = await client.next();
    expect(response.result).toEqual({ ok: true });

    const reason = await running.closed;
    expect(reason).toBe('host.shutdown');
    expect(existsSync(hostPaths(home).socket)).toBe(false);
    expect(existsSync(hostPaths(home).token)).toBe(false);
    expect(existsSync(hostPaths(home).pid)).toBe(false);

    // Хост уже остановлен методом — из списка на общую очистку его убираем.
    hosts = hosts.filter((h) => h !== running);
    client.close();
  });
});

describe('локаль ошибок RPC', () => {
  it('переводит текст ошибки Parley для окна и сохраняет код', async () => {
    const { home, token } = await boot();
    await mkdir(path.join(home, 'desktop'));
    await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ locale: 'ru' }));
    const client = connectRaw(hostPaths(home).socket);
    try {
      await waitConnected(client.socket);
      await hello(client, token, { client: 'desktop' });
      client.send({ id: 298, method: 'memory.get', params: { projectPath: 'relative/path' } });
      expect((await client.next()).error).toMatchObject({
        code: 'bad_request',
        message: 'Укажите абсолютный путь к проекту.',
      });
    } finally {
      client.close();
    }
  });
});

describe('уведомления', () => {
  // Окно восстанавливает раскладку и шлёт `pty.resize` терминалу сессии, чей
  // PTY остался у прежнего хоста. Бросок обработчика уведомления ронял хост,
  // окно поднимало новый — и тот падал на том же уведомлении.
  it('брошенное обработчиком уведомления исключение не роняет хост', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    await hello(client, token);

    const ref = { projectPath: '/нет-такого', workId: 'w-01', sessionId: 's-01' };
    client.send({ method: 'pty.resize', params: { ref, cols: 80, rows: 24 } });
    client.send({ method: 'pty.input', params: { ref, data: 'x' } });
    // activity.seen чужой сессии хост тихо пропускает (кусок 4.1).
    client.send({ method: 'activity.seen', params: { ref } });
    client.send({ id: 300, method: 'host.info', params: {} });

    const response = await client.next();
    expect(response.result).toMatchObject({ clients: 1 });
    client.close();
  });
});

/** Хост больше не объявляет снятые методы: настройки Kimi через ACP и чат Grok. */
const protocolMethods = (): string[] => [...Object.keys(METHODS), ...Object.keys(NOTIFICATIONS), ...GUEST_OWNER_METHODS, ...Object.keys(linkOwnerMethodSchemas)]
  .filter((name) => name !== 'kimi.getState' && name !== 'kimi.setConfig' && !name.startsWith('grok.'))
  .sort();

describe('список методов в hello', () => {
  it('advertises a registered feed.progress handler and validates its strict params', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    const response = await hello(client, token);
    expect((response.result as { methods: string[] }).methods).toContain('feed.progress');
    const ref = { projectPath: '/missing-progress-project', workId: 'w-1', sessionId: 's-01' };
    client.send({ id: 610, method: 'feed.progress', params: { ref } });
    expect((await client.next()).error).toMatchObject({ code: 'not_found' });
    for (const extra of [{ agentId: 'SECRET' }, { path: '/SECRET' }, { limit: 99 }]) {
      client.send({ id: 611, method: 'feed.progress', params: { ref, ...extra } });
      expect((await client.next()).error).toMatchObject({ code: 'bad_request' });
    }
    client.close();
  });

  it('methods — отсортированные METHODS и NOTIFICATIONS с включённой синхронизацией карты', async () => {
    const { home, token } = await boot();
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);

    const response = await hello(client, token);
    const methods = (response.result as { methods: string[] }).methods;
    expect(methods).toEqual(protocolMethods());
    expect(methods).toContain('works.sync');
    expect(methods).toContain('works.mailState');
    expect((response.result as { features: string[] }).features).toContain(WORKS_SYNC_FEATURE);
    expect(methods).toContain('hello');
    expect(methods).toContain('works.rename');
    expect(methods).toContain('works.setStatus');
    // Новые методы комнат (дизайн комнат, 3.2): окно по этому списку решает, показывать ли
    // вступление в комнату и кнопки решения.
    expect(methods).toContain('rooms.addMember');
    expect(methods).toContain('rooms.resolveProposal');
    // Лента вида «Chat» (план 2026-10-01, Task 2): без `feed.snapshot` окно вид Chat не предлагает.
    for (const name of ['feed.snapshot', 'feed.subscribe', 'feed.unsubscribe', 'feed.decide', 'feed.interrupt']) {
      expect(methods).toContain(name);
    }
    // Меню «модель · effort» в чате (спека нормалайзера, 5.9): без обоих методов смены окно меню не показывает.
    expect(methods).toContain('sessions.setEffort');
    expect(methods).toContain('sessions.setModel');
    // Rename сессии из меню её строки: без метода окно пункта не показывает.
    expect(methods).toContain('sessions.rename');
    // Архив комнаты: без обоих методов окно пунктов Archive и Reopen не показывает (useHostSupports).
    expect(methods).toContain('rooms.archive');
    expect(methods).toContain('rooms.reopen');
    // Расход токенов комнаты: без метода окно значок не показывает (useHostSupports).
    expect(methods).toContain('rooms.usage');
    // Ёмкость машины (спека 2026-10-30, 4.5): без метода окно сегмент «Agents» не показывает.
    expect(methods).toContain('capacity.get');
    // Согласия на папку для Codex (спека 2026-10-21, 4.4): без них окно, остров и Settings → Projects молчат.
    for (const name of ['consents.list', 'consents.decide', 'trust.list', 'trust.check', 'trust.grant', 'trust.revoke']) {
      expect(methods).toContain(name);
    }
    client.close();
  });
});

describe('активность для нового клиента', () => {
  /** Следующее сообщение, подходящее под условие; остальные рассылки пропускаются. */
  async function nextMatching(
    client: TestClient,
    match: (message: RawMessage) => boolean,
    timeoutMs = 10_000,
  ): Promise<RawMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('не дождались сообщения');
      const message = await Promise.race([
        client.next(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('не дождались сообщения')), left),
        ),
      ]);
      if (match(message)) return message;
    }
  }

  const blockedOf =
    (ref: SessionRef) =>
    (message: RawMessage): boolean => {
      if (message.event !== 'activity.changed') return false;
      const data = message.data as { ref: SessionRef; activity: { activity: string } };
      return data.ref.sessionId === ref.sessionId && data.activity.activity === 'blocked';
    };

  it('сессия в blocked: второй клиент сразу после ответа на hello получает её activity.changed', async () => {
    const { home, token } = await boot();
    const dir = await mkdtemp(path.join(tmpdir(), 'parley-server-project-'));
    projects.push(dir);

    // Журнал с PermissionRequest лежит до записи сессии в карту: первое же
    // чтение журнала новой сессии видит её ждущей разрешения.
    const map = await createWork(dir, { title: 'Работа' });
    const events = workPaths(dir, map.work.id).events;
    await mkdir(events, { recursive: true });
    let sessionId = '';
    await updateMap(dir, map.work.id, (current) => {
      sessionId = addSession(current, { provider: 'claude', label: 'план', task: 'т' }).id;
    });
    await writeFile(
      path.join(events, `${sessionId}.jsonl`),
      `${JSON.stringify({ hook_event_name: 'UserPromptSubmit' })}\n${JSON.stringify({ hook_event_name: 'PermissionRequest' })}\n`,
    );
    const ref: SessionRef = { projectPath: dir, workId: map.work.id, sessionId };

    const first = connectRaw(hostPaths(home).socket);
    await waitConnected(first.socket);
    await hello(first, token, { client: 'first' });
    // Первый клиент дожидается blocked рассылкой — хост точно знает состояние.
    await nextMatching(first, blockedOf(ref));

    const second = connectRaw(hostPaths(home).socket);
    await waitConnected(second.socket);
    const response = await hello(second, token, { client: 'second' });
    expect((response.result as { methods: string[] }).methods).toEqual(protocolMethods());

    const replay = await second.next();
    expect(replay.event).toBe('activity.changed');
    expect(replay.data).toMatchObject({ ref, activity: { activity: 'blocked' } });

    first.close();
    second.close();
  }, 20_000);
});

describe('канал агента к браузеру: от HTTP до окна и обратно (спека браузера 3.7; этап B2)', () => {
  const STUB = fileURLToPath(new URL('../test/stub-agent.mjs', import.meta.url));
  const PAGE = 'http://localhost:5173/';

  /** Следующее сообщение, подходящее под условие; остальные рассылки пропускаются. */
  async function until(client: TestClient, match: (message: RawMessage) => boolean, timeoutMs = 10_000): Promise<RawMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('не дождались сообщения');
      const message = await Promise.race([
        client.next(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('не дождались сообщения')), left)),
      ]);
      if (match(message)) return message;
    }
  }

  async function post(url: string, token: string, body: unknown): Promise<{ status: number; json: unknown }> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, json: text === '' ? null : (JSON.parse(text) as unknown) };
  }

  it('токен сессии — из её конфига MCP; операция уходит окну с browser-agent и возвращается ответом окна; окно ушло — window_not_connected; сессия остановлена — токен 401', async () => {
    const { home, token } = await boot();
    const project = await mkdtemp(path.join(tmpdir(), 'parley-server-agent-'));
    projects.push(project);
    const argsFile = path.join(project, 'args.json');
    process.env['PARLEY_CLAUDE_BIN'] = STUB;
    process.env['STUB_ARGS_FILE'] = argsFile;
    try {
      const map = await createWork(project, { title: 'Работа' });
      const window = connectRaw(hostPaths(home).socket);
      await waitConnected(window.socket);
      const answer = await hello(window, token, { client: 'desktop', features: [BROWSER_AGENT_FEATURE] });
      expect((answer.result as { methods: string[] }).methods).toContain('browser.agentResult');

      window.send({ id: 901, method: 'sessions.create', params: { projectPath: project, workId: map.work.id, provider: 'claude', label: 'агент', task: '', parent: null } });
      const created = await until(window, (message) => message.id === 901);
      expect(created.error).toBeUndefined();
      const ref = (created.result as { ref: SessionRef }).ref;

      // Адрес и токен — из конфига MCP-сервера, как их берёт настоящий parley-mcp.
      const deadline = Date.now() + 10_000;
      while (!existsSync(argsFile)) {
        if (Date.now() > deadline) throw new Error('стаб не записал аргументы');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const args = JSON.parse(await readFile(argsFile, 'utf8')) as { argv: string[]; env: Record<string, string | null> };
      const config = JSON.parse(await readFile(args.argv[args.argv.indexOf('--mcp-config') + 1] as string, 'utf8')) as {
        mcpServers: { parley: { env: Record<string, string> } };
      };
      const { PARLEY_AGENT_URL: url, PARLEY_AGENT_TOKEN: agentToken } = config.mcpServers.parley.env;
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/agent\/browser$/);
      expect(agentToken).toMatch(/^[0-9a-f]{64}$/);
      expect(args.env['PARLEY_AGENT_TOKEN']).toBeNull();

      // Чужой токен — 401.
      expect((await post(url as string, 'f'.repeat(64), { op: 'open', args: { url: PAGE } })).status).toBe(401);

      // Операция: HTTP → окно (событие) → окно отвечает методом → HTTP.
      const opened = post(url as string, agentToken as string, { op: 'open', args: { url: PAGE } });
      const event = await until(window, (message) => message.event === 'browser.agentOp');
      expect(event.data).toMatchObject({ ref, label: 'S01', op: 'open', args: { url: PAGE } });
      const { opId } = event.data as { opId: string };
      const result = { tab: 't1', url: PAGE, reused: false, notes: [] };
      window.send({ id: 902, method: 'browser.agentResult', params: { opId, ok: true, result } });
      expect((await until(window, (message) => message.id === 902)).result).toEqual({ accepted: true });
      expect(await opened).toEqual({ status: 200, json: { ok: true, result } });
      // Поздний повтор того же ответа — не принят.
      window.send({ id: 903, method: 'browser.agentResult', params: { opId, ok: true, result } });
      expect((await until(window, (message) => message.id === 903)).result).toEqual({ accepted: false });

      // Окно ушло посреди операции — агенту сразу window_not_connected.
      const dropped = post(url as string, agentToken as string, { op: 'open', args: { url: PAGE } });
      await until(window, (message) => message.event === 'browser.agentOp');
      window.close();
      expect(await dropped).toEqual({ status: 200, json: { ok: false, error: { code: 'window_not_connected', message: expect.any(String) as unknown as string } } });

      // Окон нет совсем — тот же отказ, без ожидания.
      expect((await post(url as string, agentToken as string, { op: 'open', args: { url: PAGE } })).json).toMatchObject({ ok: false, error: { code: 'window_not_connected' } });

      // Сессия остановлена — токен снят.
      const second = connectRaw(hostPaths(home).socket);
      await waitConnected(second.socket);
      await hello(second, token, { client: 'desktop', features: [BROWSER_AGENT_FEATURE] });
      second.send({ id: 904, method: 'sessions.stop', params: { ref } });
      await until(second, (message) => message.id === 904);
      const stopDeadline = Date.now() + 10_000;
      for (;;) {
        const status = (await post(url as string, agentToken as string, { op: 'open', args: { url: PAGE } })).status;
        if (status === 401) break;
        if (Date.now() > stopDeadline) throw new Error('токен остановленной сессии остался в силе');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      second.close();
    } finally {
      delete process.env['PARLEY_CLAUDE_BIN'];
      delete process.env['STUB_ARGS_FILE'];
    }
  }, 40_000);
});

describe('медленные запросы', () => {
  /** Сервер без хоста: свои обработчики и часы, которые отдают заданные отметки по одной на вызов. */
  async function slowServer(marks: number[], handler: () => Promise<unknown>) {
    const home = await tempHome();
    homes.push(home);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
    const queue = [...marks];
    const server = createHostServer({
      context,
      token: 't',
      helloTimeoutMs: 5000,
      methodHandlers: { 'host.info': handler as never },
      notificationHandlers: {},
      registerClient: () => {},
      unregisterClient: () => {},
      now: () => queue.shift() ?? 0,
    });
    const socketPath = path.join(home, 'slow.sock');
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = connectRaw(socketPath);
    await waitConnected(client.socket);
    await hello(client, 't');
    return { log, client, close: () => { client.close(); server.close(); } };
  }

  it('запрос от порога и дольше пишет строку с method, ms и bytes', async () => {
    const { log, client, close } = await slowServer([0, SLOW_REQUEST_MS + 500], async () => ({ ok: true }));
    client.send({ id: 900, method: 'host.info', params: {} });
    await client.next();
    expect(log.warn).toHaveBeenCalledWith('медленный запрос', expect.objectContaining({
      method: 'host.info',
      ms: SLOW_REQUEST_MS + 500,
      bytes: Buffer.byteLength(JSON.stringify({ ok: true }), 'utf8'),
    }));
    close();
  });

  it('быстрый запрос строки не пишет', async () => {
    const { log, client, close } = await slowServer([0, 10], async () => ({ ok: true }));
    client.send({ id: 901, method: 'host.info', params: {} });
    await client.next();
    expect(log.warn).not.toHaveBeenCalled();
    close();
  });

  it('медленная ошибка пишет поле error с кодом и без bytes', async () => {
    const { log, client, close } = await slowServer([0, 2000], async () => {
      throw new HostError('conflict', 'занято');
    });
    client.send({ id: 902, method: 'host.info', params: {} });
    await client.next();
    const fields = log.warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(log.warn.mock.calls[0]?.[0]).toBe('медленный запрос');
    expect(fields).toMatchObject({ method: 'host.info', ms: 2000, error: 'conflict' });
    expect(fields).not.toHaveProperty('bytes');
    close();
  });

  it('бросающий log.warn не даёт второго ответа: клиент получает ровно один result', async () => {
    const { log, client, close } = await slowServer([0, 2000], async () => ({ ok: true }));
    log.warn.mockImplementation(() => {
      throw new Error('диск полон');
    });
    client.send({ id: 903, method: 'host.info', params: {} });
    const first = await client.next();
    expect(first).toMatchObject({ id: 903, result: { ok: true } });
    client.send({ id: 904, method: 'host.info', params: {} });
    const second = await client.next();
    expect(second.id).toBe(904);
    expect(log.warn).toHaveBeenCalled();
    close();
  });
});

describe('роль remote: белый список этапа A (спека мобильного приложения 4.1–4.3)', () => {
  const remoteAdvertised = new Set<string>(['hello', ...REMOTE_METHODS]);

  /** Сообщения до ответа с этим `id` включительно: события, пришедшие раньше, видны все. */
  async function collectUntil(client: TestClient, id: number): Promise<RawMessage[]> {
    const seen: RawMessage[] = [];
    for (;;) {
      const message = await client.next();
      seen.push(message);
      if (message.id === id) return seen;
    }
  }

  async function connectAs(home: string, token: string, client: string, features?: string[]) {
    const socket = connectRaw(hostPaths(home).socket);
    await waitConnected(socket.socket);
    const answer = await hello(socket, token, { client, ...(features === undefined ? {} : { features }) });
    return { client: socket, answer: answer.result as { methods: string[]; features: string[] } };
  }

  it('hello: methods ⊆ REMOTE_METHODS ∪ {hello}, features содержит remote-policy-1; desktop видит все методы', async () => {
    const { home, token } = await boot();
    const remote = await connectAs(home, token, 'remote');
    expect(remote.answer.methods.length).toBeGreaterThan(1);
    for (const name of remote.answer.methods) expect(remoteAdvertised.has(name)).toBe(true);
    expect(remote.answer.methods).toContain('hello');
    expect(remote.answer.methods).toContain('works.list');
    expect(remote.answer.features).toContain(REMOTE_POLICY_FEATURE);
    // Диспетчер доски: флаг только в локальном `hello`, методы удалённому клиенту закрыты.
    expect(remote.answer.features).not.toContain(BOARD_DISPATCH_FEATURE);
    expect(remote.answer.methods).not.toContain('board.dispatch.list');
    remote.client.send({ id: 12, method: 'board.dispatch.list', params: { projectPath: '/p' } });
    expect((await remote.client.next()).error).toMatchObject({ code: 'unknown_method' });
    expect(remote.answer.methods).not.toContain('board.dispatch.resultDiff');
    remote.client.send({ id: 13, method: 'board.dispatch.resultDiff', params: { rowId: 'bd7' } });
    expect((await remote.client.next()).error).toMatchObject({ code: 'unknown_method' });

    const desktop = await connectAs(home, token, 'desktop');
    expect(desktop.answer.methods).toEqual(protocolMethods());
    expect(desktop.answer.methods).toContain('board.dispatch.list');
    expect(desktop.answer.methods).toContain('board.dispatch.resultDiff');
    desktop.client.send({ id: 14, method: 'board.dispatch.resultDiff', params: { rowId: 'bd7' } });
    expect((await desktop.client.next()).error).toMatchObject({ code: 'not_found' });
    expect(desktop.answer.features).toContain(BOARD_DISPATCH_FEATURE);
    expect(desktop.answer.features).toContain(REMOTE_POLICY_FEATURE);
    for (const { features } of [remote.answer, desktop.answer]) {
      expect(features.includes('grok-shared-terminal')).toBe(process.platform !== 'win32');
    }
    remote.client.close();
    desktop.client.close();
  });

  it('settings.set — unknown_method, works.list — результат', async () => {
    const { home, token } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    client.send({ id: 10, method: 'settings.set', params: { key: 'telegram.enabled', value: 'true' } });
    expect((await client.next()).error).toMatchObject({ code: 'unknown_method' });
    client.send({ id: 11, method: 'works.list', params: {} });
    const listed = (await collectUntil(client, 11)).at(-1);
    expect(listed?.error).toBeUndefined();
    expect(listed?.result).toBeDefined();
    client.close();
  });

  it('методы совместимости Kimi не объявляются и недоступны удалённому клиенту', async () => {
    const { home, token } = await boot();
    const { client, answer } = await connectAs(home, token, 'remote');
    const ref = { projectPath: '/kimi', workId: 'w-01', sessionId: 's-01' };
    for (const [method, params] of [
      ['kimi.getControl', { ref }],
      ['kimi.setControl', { ref, target: 'terminal' }],
    ] as const) {
      expect(answer.methods).not.toContain(method);
      client.send({ id: 15, method, params });
      expect(await client.next()).toMatchObject({ id: 15, error: { code: 'unknown_method' } });
    }
    client.close();
  });

  it('assistant.stopPlan, assistant.journal и settings.set от remote — unknown_method', async () => {
    const { home, token } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    let id = 3000;
    for (const [method, params] of [['assistant.stopPlan', { proposalId: 'p1' }], ['assistant.journal', {}], ['settings.set', { key: 'assistantAutonomy', value: 'true' }]] as const) {
      id += 1;
      client.send({ id, method, params });
      expect((await collectUntil(client, id)).at(-1)?.error, method).toMatchObject({ code: 'unknown_method' });
    }
    client.close();
  });

  it('voiceProvider.* от remote — unknown_method, значение параметра в ответ не попадает', async () => {
    const { home, token } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    let id = 2000;
    for (const method of ['voiceProvider.get', 'voiceProvider.setKey', 'voiceProvider.clearKey', 'voiceProvider.check']) {
      id += 1;
      client.send({ id, method, params: { key: 'marker-remote-value' } });
      const answer = (await collectUntil(client, id)).at(-1);
      expect(answer?.error, method).toMatchObject({ code: 'unknown_method' });
      expect(JSON.stringify(answer), method).not.toContain('marker-remote-value');
    }
    client.close();
  });

  it('каждый метод протокола вне REMOTE_METHODS — unknown_method при любых параметрах, до схемы', async () => {
    const { home, token, running } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    const allowed = new Set<string>(REMOTE_METHODS);
    const forbidden = Object.keys(METHODS).filter((name) => !allowed.has(name));
    expect(forbidden).toContain('host.shutdown');
    let id = 1000;
    for (const method of forbidden) {
      id += 1;
      // Параметры, не проходящие ни одну схему: ответ — unknown_method, а не bad_request с текстом схемы.
      client.send({ id, method, params: { '__no_such_field__': 1 } });
      const answer = (await collectUntil(client, id)).at(-1);
      expect(answer?.error, method).toMatchObject({ code: 'unknown_method' });
    }
    // Хост жив: host.shutdown до обработчика не дошёл.
    expect(running.context.clients()).toHaveLength(1);
    client.close();
  });

  it('повторный hello не меняет роль: ответ unknown_method, settings.set по-прежнему закрыт', async () => {
    const { home, token, running } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    client.send({ id: 20, method: 'hello', params: { token, protocol: PROTOCOL_VERSION, client: 'desktop' } });
    expect((await collectUntil(client, 20)).at(-1)?.error).toMatchObject({ code: 'unknown_method' });
    client.send({ id: 21, method: 'settings.set', params: { key: 'k', value: 'v' } });
    expect((await collectUntil(client, 21)).at(-1)?.error).toMatchObject({ code: 'unknown_method' });
    expect(running.context.clients().map((entry) => entry.role)).toEqual(['remote']);
    client.close();
  });

  it('jobs.submit с context: принят и записан; 7 реплик или больше 4 КиБ — bad_request, job не создан (m-3629)', async () => {
    const { home, token } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    const base = { correlation: { mode: 'text' } };
    const turn = { role: 'human', text: 'Create a room called Alpha' };
    const stored = (key: string) => workDb().prepare('SELECT context_json, origin FROM assistant_jobs WHERE idempotency_key = ?').get(key);

    client.send({ id: 40, method: 'jobs.submit', params: { ...base, text: 'add an agent', idempotencyKey: 'ctx-ok', context: { recentTurns: [turn] } } });
    const accepted = (await collectUntil(client, 40)).at(-1);
    expect(accepted?.error).toBeUndefined();
    expect(accepted?.result).toMatchObject({ jobId: expect.any(String) });
    expect(stored('ctx-ok')).toEqual({ context_json: JSON.stringify({ recentTurns: [turn] }), origin: 'mobile' });

    const heavy = Array.from({ length: 6 }, () => ({ role: 'human', text: '日'.repeat(300) }));
    const seven = Array.from({ length: 7 }, () => turn);
    for (const [id, key, recentTurns] of [[41, 'ctx-big', heavy], [42, 'ctx-seven', seven]] as const) {
      client.send({ id, method: 'jobs.submit', params: { ...base, text: 'add an agent', idempotencyKey: key, context: { recentTurns } } });
      expect((await collectUntil(client, id)).at(-1)?.error, key).toMatchObject({ code: 'bad_request' });
      expect(stored(key), key).toBeUndefined();
    }
    client.close();
  });

  it('broadcast: telegram.changed и pty.exit (и готовой строкой) не доходят, works.changed доходит; pty.resync через client.send отфильтрован', async () => {
    const { home, token, running } = await boot();
    const { client } = await connectAs(home, token, 'remote');
    const registered = running.context.clients().find((entry) => entry.role === 'remote');
    expect(registered).toBeDefined();

    running.context.broadcast('telegram.changed', { marker: 'forbidden-1' } as never);
    // `feed.changed` с A27 — событие этапа A (уходит подписанным на ленту), поэтому запретные здесь — события этапа B.
    const exitData = { marker: 'forbidden-2' };
    running.context.broadcast('pty.exit', exitData as never, undefined, encodeLine({ event: 'pty.exit', data: exitData } as never));
    registered?.send({ event: 'pty.resync', data: { marker: 'forbidden-3' } } as never);
    registered?.sendLine?.(encodeLine({ event: 'pty.output', data: { marker: 'forbidden-4' } } as never));
    running.context.broadcast('works.changed', { marker: 'allowed' } as never);
    client.send({ id: 30, method: 'host.info', params: {} });

    const seen = await collectUntil(client, 30);
    const events = seen.filter((message) => message.event !== undefined);
    for (const message of events) expect((REMOTE_EVENTS as readonly string[]).includes(message.event as string)).toBe(true);
    expect(JSON.stringify(seen)).not.toContain('forbidden-');
    expect(events).toContainEqual({ event: 'works.changed', data: { marker: 'allowed' } });
    client.close();
  });

  it('признаки remote — только compact-works и rooms-mail: заявленный browser-agent / assistant-actions не делает мост окном', async () => {
    const { home, token, running } = await boot();
    const { client } = await connectAs(home, token, 'remote', [
      BROWSER_AGENT_FEATURE,
      `${BROWSER_AGENT_FEATURE}:open`,
      ASSISTANT_ACTIONS_FEATURE,
      COMPACT_WORKS_FEATURE,
      ROOMS_MAIL_FEATURE,
    ]);
    const [registered] = running.context.clients();
    expect(registered?.role).toBe('remote');
    expect([...(registered?.features ?? [])].sort()).toEqual([COMPACT_WORKS_FEATURE, ROOMS_MAIL_FEATURE].sort());
    // Те же условия, по которым хост выбирает окно для операций браузера и решает, показаны ли действия ассистента.
    expect(running.context.clients().filter((entry) => entry.features.has(BROWSER_AGENT_FEATURE))).toEqual([]);
    expect(running.context.clients().some((entry) => entry.features.has(ASSISTANT_ACTIONS_FEATURE))).toBe(false);

    // Полный клиент заявляет то же — и получает всё заявленное.
    const desktop = await connectAs(home, token, 'desktop', [BROWSER_AGENT_FEATURE, ASSISTANT_ACTIONS_FEATURE]);
    const full = running.context.clients().find((entry) => entry.role === undefined);
    expect(full?.features.has(BROWSER_AGENT_FEATURE)).toBe(true);
    expect(full?.features.has(ASSISTANT_ACTIONS_FEATURE)).toBe(true);
    client.close();
    desktop.client.close();
  });

  describe('сервер со шпионами', () => {
    async function spyServer() {
      const home = await tempHome();
      homes.push(home);
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
      const resolveProposal = vi.fn(async () => ({ messageId: 'm-1' }));
      const settingsSet = vi.fn(async () => ({}));
      const ptyInput = vi.fn();
      const ptyResize = vi.fn();
      const registered: Client[] = [];
      const server = createHostServer({
        context,
        token: 't',
        helloTimeoutMs: 5000,
        methodHandlers: { 'rooms.resolveProposal': resolveProposal as never, 'settings.set': settingsSet as never, 'host.info': (async () => ({})) as never },
        notificationHandlers: { 'pty.input': ptyInput as never, 'pty.resize': ptyResize as never },
        registerClient: (client) => registered.push(client),
        unregisterClient: () => {},
      });
      const socketPath = path.join(home, 'spy.sock');
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const connect = async (name?: string): Promise<TestClient> => {
        const client = connectRaw(socketPath);
        await waitConnected(client.socket);
        if (name !== undefined) await hello(client, 't', { client: name });
        return client;
      };
      return { log, resolveProposal, settingsSet, ptyInput, ptyResize, registered, connect, close: () => server.close() };
    }

    const proposal = { projectPath: '/p', workId: 'w-1', roomId: 'r-1', proposalId: 'm-1', action: 'accept' };
    const ref = { projectPath: '/p', workId: 'w-1', sessionId: 's-01' };

    it('rooms.resolveProposal без rev — bad_request, обработчик не вызван; с rev — вызван; у desktop без rev — вызван', async () => {
      const spies = await spyServer();
      const remote = await spies.connect('remote');
      remote.send({ id: 40, method: 'rooms.resolveProposal', params: proposal });
      expect((await remote.next()).error).toMatchObject({ code: 'bad_request' });
      expect(spies.resolveProposal).not.toHaveBeenCalled();
      remote.send({ id: 41, method: 'rooms.resolveProposal', params: { ...proposal, rev: 0 } });
      expect((await remote.next()).result).toEqual({ messageId: 'm-1' });
      expect(spies.resolveProposal).toHaveBeenCalledTimes(1);

      const desktop = await spies.connect('desktop');
      desktop.send({ id: 42, method: 'rooms.resolveProposal', params: proposal });
      expect((await desktop.next()).result).toEqual({ messageId: 'm-1' });
      expect(spies.resolveProposal).toHaveBeenCalledTimes(2);
      remote.close();
      desktop.close();
      spies.close();
    });

    it('уведомления pty.input и pty.resize от remote до обработчика не доходят и пишутся в лог; от desktop — доходят', async () => {
      const spies = await spyServer();
      const remote = await spies.connect('remote');
      remote.send({ method: 'pty.input', params: { ref, data: 'rm -rf ~\r' } });
      remote.send({ method: 'pty.resize', params: { ref, cols: 80, rows: 24 } });
      // Уведомление с нечисловым id — тоже уведомление, а не запрос в обход списка.
      remote.send({ id: 'x', method: 'pty.input', params: { ref, data: 'x' } });
      remote.send({ id: 43, method: 'host.info', params: {} });
      expect((await remote.next()).id).toBe(43);
      expect(spies.ptyInput).not.toHaveBeenCalled();
      expect(spies.ptyResize).not.toHaveBeenCalled();
      const dropped = spies.log.warn.mock.calls.map((call) => (call[1] as { method?: string }).method);
      expect(dropped).toEqual(['pty.input', 'pty.resize', 'pty.input']);

      const desktop = await spies.connect('desktop');
      desktop.send({ method: 'pty.input', params: { ref, data: 'x' } });
      desktop.send({ method: 'pty.resize', params: { ref, cols: 80, rows: 24 } });
      desktop.send({ id: 44, method: 'host.info', params: {} });
      expect((await desktop.next()).id).toBe(44);
      expect(spies.ptyInput).toHaveBeenCalledTimes(1);
      expect(spies.ptyResize).toHaveBeenCalledTimes(1);
      remote.close();
      desktop.close();
      spies.close();
    });

    it('запрос с id-уведомлением (pty.input с числовым id) от remote — unknown_method, обработчик не вызван', async () => {
      const spies = await spyServer();
      const remote = await spies.connect('remote');
      remote.send({ id: 45, method: 'pty.input', params: { ref, data: 'x' } });
      expect((await remote.next()).error).toMatchObject({ code: 'unknown_method' });
      expect(spies.ptyInput).not.toHaveBeenCalled();
      remote.close();
      spies.close();
    });

    it('имена со свойств прототипа (constructor, toString, __proto__) от remote — unknown_method или лог, до parseIncoming', async () => {
      const spies = await spyServer();
      const remote = await spies.connect('remote');
      let id = 50;
      for (const method of ['constructor', 'toString', '__proto__']) {
        id += 1;
        remote.send({ id, method, params: {} });
        expect((await remote.next()).error).toMatchObject({ code: 'unknown_method' });
        remote.send({ method, params: {} });
      }
      remote.send({ id: 59, method: 'host.info', params: {} });
      expect((await remote.next()).id).toBe(59);
      expect(spies.log.warn).toHaveBeenCalledTimes(3);
      remote.close();
      spies.close();
    });

    it('отклонённый hello — конец: верный hello следом в том же чанке не регистрирует клиента', async () => {
      const spies = await spyServer();
      const client = await spies.connect();
      const bad = { id: 1, method: 'hello', params: { token: 'не-тот', protocol: PROTOCOL_VERSION, client: 'remote' } };
      const good = { id: 2, method: 'hello', params: { token: 't', protocol: PROTOCOL_VERSION, client: 'desktop' } };
      const settings = { id: 3, method: 'settings.set', params: { key: 'k', value: 'v' } };
      client.socket.write(`${JSON.stringify(bad)}\n${JSON.stringify(good)}\n${JSON.stringify(settings)}\n`);
      expect((await client.next()).error).toMatchObject({ code: 'unauthorized' });
      await waitClosed(client.socket);
      expect(spies.registered).toEqual([]);
      expect(spies.settingsSet).not.toHaveBeenCalled();
      spies.close();
    });

    it('кадр до hello отклонён — следующий hello в том же чанке не принят', async () => {
      const spies = await spyServer();
      const client = await spies.connect();
      const early = { method: 'pty.input', params: { ref, data: 'x' } };
      const good = { id: 2, method: 'hello', params: { token: 't', protocol: PROTOCOL_VERSION, client: 'desktop' } };
      client.socket.write(`${JSON.stringify(early)}\n${JSON.stringify(good)}\n`);
      await waitClosed(client.socket);
      expect(spies.registered).toEqual([]);
      expect(spies.ptyInput).not.toHaveBeenCalled();
      spies.close();
    });
  });
});

describe('роль remote: запуск с телефона (A2b, спека мобильного приложения 4.2)', () => {
  const LAUNCH = ['sessions.create', 'rooms.create', 'rooms.send'];
  const STUB = fileURLToPath(new URL('../test/stub-agent.mjs', import.meta.url));

  async function collectUntil(client: TestClient, id: number, timeoutMs = 10_000): Promise<RawMessage[]> {
    const seen: RawMessage[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no answer to ${id}`);
      const message = await Promise.race([
        client.next(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer to ${id}`)), left)),
      ]);
      seen.push(message);
      if (message.id === id) return seen;
    }
  }
  const answer = async (client: TestClient, id: number, method: string, params: unknown): Promise<RawMessage> => {
    client.send({ id, method, params });
    return (await collectUntil(client, id)).at(-1)!;
  };

  describe('сервер со шпионами', () => {
    async function launchServer(policy: { enabled: boolean; open: boolean; autonomous?: boolean } | null) {
      const home = await tempHome();
      homes.push(home);
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
      const spies = {
        'sessions.create': vi.fn(async () => ({ ref: { projectPath: '/p', workId: 'w-01', sessionId: 's-09' } })),
        'rooms.create': vi.fn(async () => ({ roomId: 'r-09' })),
        'rooms.send': vi.fn(async () => ({ messageId: 'm-09' })),
      };
      const workOpen = vi.fn(() => policy?.open ?? false);
      const roomAutonomous = vi.fn(() => policy?.autonomous ?? false);
      // Свежая карта участников `rooms.create` (b-023): по умолчанию никто не в прогоне.
      const state: { enabled: boolean; members: { workArchived: boolean; autonomous: boolean } | null } = {
        enabled: policy?.enabled ?? false,
        members: { workArchived: false, autonomous: false },
      };
      const membersState = vi.fn(async () => state.members);
      const server = createHostServer({
        context,
        token: 't',
        helloTimeoutMs: 5000,
        methodHandlers: spies as never,
        notificationHandlers: {},
        registerClient: () => {},
        unregisterClient: () => {},
        ...(policy === null
          ? {}
          : {
              remoteLaunch: {
                enabled: () => state.enabled,
                workOpen,
                roomAutonomous,
                projectKnown: () => true,
                workKnown: () => true,
                sessionKnown: () => true,
                trustFolder: async () => {},
                sessionState: async () => ({ workArchived: false, lifecycle: 'sleeping', live: true, engine: false }),
                membersState,
              },
            }),
      });
      const socketPath = path.join(home, 'launch.sock');
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const clients: TestClient[] = [];
      const connect = async (name: string) => {
        const client = connectRaw(socketPath);
        clients.push(client);
        await waitConnected(client.socket);
        const reply = await hello(client, 't', { client: name });
        return { client, methods: (reply.result as { methods: string[] }).methods };
      };
      const close = () => {
        for (const client of clients) client.close();
        server.close();
      };
      return { spies, workOpen, roomAutonomous, membersState, state, connect, close };
    }

    const session = { projectPath: '/p', workId: 'w-01', provider: 'claude', label: 'fix', task: 'do it', parent: null };
    const room = { projectPath: '/p', workId: 'w-01', title: 'Review', members: ['s-01'] };
    const letter = { projectPath: '/p', workId: 'w-01', roomId: 'r-01', to: [], text: 'task', kind: 'note' };
    const calls: Array<[string, unknown]> = [
      ['sessions.create', session],
      ['rooms.create', room],
      ['rooms.send', letter],
    ];

    it('выключено: методов запуска нет в hello.methods, вызов → unknown_method, обработчик не вызван; desktop не затронут', async () => {
      const s = await launchServer({ enabled: false, open: true });
      const remote = await s.connect('remote');
      for (const name of LAUNCH) expect(remote.methods).not.toContain(name);
      let id = 100;
      for (const [method, params] of calls) {
        expect((await answer(remote.client, ++id, method, params)).error, method).toMatchObject({ code: 'unknown_method' });
        expect(s.spies[method as keyof typeof s.spies]).not.toHaveBeenCalled();
      }
      expect(s.workOpen).not.toHaveBeenCalled();

      const desktop = await s.connect('desktop');
      for (const name of LAUNCH) expect(desktop.methods).toContain(name);
      for (const [method, params] of calls) {
        expect((await answer(desktop.client, ++id, method, params)).error, method).toBeUndefined();
        expect(s.spies[method as keyof typeof s.spies]).toHaveBeenCalledTimes(1);
      }
      s.close();
    });

    it('без политики remoteLaunch запуск закрыт', async () => {
      const s = await launchServer(null);
      const remote = await s.connect('remote');
      for (const name of LAUNCH) expect(remote.methods).not.toContain(name);
      expect((await answer(remote.client, 110, 'sessions.create', session)).error).toMatchObject({ code: 'unknown_method' });
      // Без политики известных проектов нет: trust.check отказывает, а не пропускает (критик s-199, нит).
      expect((await answer(remote.client, 111, 'trust.check', { folder: '/p' })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
      expect(s.spies['sessions.create']).not.toHaveBeenCalled();
      s.close();
    });

    it('включено и работа открыта: методы в hello.methods, обработчики вызваны, workOpen получил проект и работу', async () => {
      const s = await launchServer({ enabled: true, open: true });
      const remote = await s.connect('remote');
      for (const name of LAUNCH) expect(remote.methods).toContain(name);
      let id = 120;
      for (const [method, params] of calls) {
        expect((await answer(remote.client, ++id, method, params)).error, method).toBeUndefined();
        expect(s.spies[method as keyof typeof s.spies]).toHaveBeenCalledTimes(1);
      }
      expect(s.workOpen.mock.calls).toEqual([['/p', 'w-01'], ['/p', 'w-01'], ['/p', 'w-01']]);
      s.close();
    });

    it('чужой проект или архивная работа (workOpen → false) — bad_request, обработчик не вызван', async () => {
      const s = await launchServer({ enabled: true, open: false });
      const remote = await s.connect('remote');
      let id = 130;
      for (const [method, params] of calls) {
        expect((await answer(remote.client, ++id, method, params)).error, method).toMatchObject({ code: 'bad_request' });
        expect(s.spies[method as keyof typeof s.spies]).not.toHaveBeenCalled();
      }
      s.close();
    });

    it('agent, autonomous, recipe, origin и решение — bad_request по правилам A1c, обработчик не вызван', async () => {
      const s = await launchServer({ enabled: true, open: true });
      const remote = await s.connect('remote');
      const bad: Array<[string, unknown]> = [
        ['sessions.create', { ...session, agent: 'x' }],
        ['rooms.create', { ...room, mode: 'autonomous' }],
        ['rooms.create', { ...room, origin: ['s-01', 's-02'] }],
        ['rooms.create', { ...room, recipe: { id: 'r', source: 'builtin', name: 'n', mode: 'free', agents: [] } }],
        ['rooms.send', { ...letter, kind: 'decision' }],
        ['rooms.send', { ...letter, roomId: null }],
      ];
      let id = 140;
      for (const [method, params] of bad) {
        expect((await answer(remote.client, ++id, method, params)).error, JSON.stringify(params)).toMatchObject({ code: 'bad_request' });
      }
      for (const spy of Object.values(s.spies)) expect(spy).not.toHaveBeenCalled();
      s.close();
    });

    it('письмо remote в автономную комнату — bad_request, обработчик не вызван; desktop пишет как прежде', async () => {
      const s = await launchServer({ enabled: true, open: true, autonomous: true });
      const remote = await s.connect('remote');
      expect((await answer(remote.client, 160, 'rooms.send', letter)).error).toMatchObject({
        code: 'bad_request',
        message: 'the phone cannot write into an autonomous room',
      });
      expect(s.spies['rooms.send']).not.toHaveBeenCalled();
      expect(s.roomAutonomous.mock.calls).toEqual([['/p', 'w-01', 'r-01']]);
      // Запуск сессии и комнаты от режима комнат не зависит.
      expect((await answer(remote.client, 161, 'rooms.create', room)).error).toBeUndefined();
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, 162, 'rooms.send', letter)).error).toBeUndefined();
      expect(s.spies['rooms.send']).toHaveBeenCalledTimes(1);
      s.close();
    });

    it('b-023: rooms.create с телефона — ворота по свежей карте участников до обработчика; окно ими не ограничено', async () => {
      const s = await launchServer({ enabled: true, open: true });
      const remote = await s.connect('remote');
      let id = 170;
      // Никто не в прогоне: комната создаётся, ворота получили проект, работу и участников.
      expect((await answer(remote.client, ++id, 'rooms.create', room)).error).toBeUndefined();
      expect(s.membersState.mock.calls).toEqual([['/p', 'w-01', ['s-01']]]);
      // Участник в автономном прогоне, архивная работа и пропавшая работа — отказ до обработчика.
      for (const [members, error] of [
        [{ workArchived: false, autonomous: true }, { code: 'conflict', message: 'the phone does not change sessions of an autonomous run' }],
        [{ workArchived: true, autonomous: false }, { code: 'conflict', message: 'the work is archived' }],
        [null, { code: 'bad_request', message: 'unknown project or work' }],
      ] as const) {
        s.state.members = members;
        expect((await answer(remote.client, ++id, 'rooms.create', room)).error, JSON.stringify(members)).toMatchObject(error);
      }
      expect(s.spies['rooms.create']).toHaveBeenCalledTimes(1);
      // Окно с теми же участниками: ворот нет, обработчик вызван.
      s.state.members = { workArchived: false, autonomous: true };
      const asked = s.membersState.mock.calls.length;
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, ++id, 'rooms.create', room)).error).toBeUndefined();
      expect(s.spies['rooms.create']).toHaveBeenCalledTimes(2);
      expect(s.membersState).toHaveBeenCalledTimes(asked);
      s.close();
    });

    describe('проекты чтений и решений (критик W11)', () => {
      const ref = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
      const reads: Array<[string, Record<string, unknown>]> = [
        ['context.messages', { projectPath: '/p', workId: 'w-01', roomId: null }],
        ['context.letter', { projectPath: '/p', workId: 'w-01', id: 'm-1' }],
        ['context.text', { projectPath: '/p', workId: 'w-01', ref: { kind: 'goal' } }],
        ['roles.list', { projectPath: '/p' }],
        ['feed.snapshot', { ref, scope: 'attention' }],
        ['feed.decide', { ref, cardId: 'c-1', decision: { kind: 'permission', behavior: 'deny' } }],
        ['rooms.resolveProposal', { projectPath: '/p', workId: 'w-01', roomId: 'r-1', proposalId: 'm-1', action: 'accept', rev: 0 }],
      ];

      async function readServer(known: { projects: string[]; works: string[] }) {
        const home = await tempHome();
        homes.push(home);
        const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
        const spies = Object.fromEntries(
          [...reads.map(([method]) => method), 'works.list', 'host.info', 'providers.list'].map((method) => [method, vi.fn(async () => ({ ok: true }))]),
        );
        const server = createHostServer({
          context,
          token: 't',
          helloTimeoutMs: 5000,
          methodHandlers: spies as never,
          notificationHandlers: {},
          registerClient: () => {},
          unregisterClient: () => {},
          remoteLaunch: {
            enabled: () => true,
            workOpen: () => true,
            roomAutonomous: () => false,
            projectKnown: (projectPath) => known.projects.includes(projectPath),
            workKnown: (projectPath, workId) => known.works.includes(`${projectPath}#${workId}`),
            sessionKnown: () => true,
            trustFolder: async () => {},
            sessionState: async () => ({ workArchived: false, lifecycle: 'sleeping', live: true, engine: false }),
          },
        });
        const socketPath = path.join(home, 'reads.sock');
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
        const clients: TestClient[] = [];
        const connect = async (name: string) => {
          const client = connectRaw(socketPath);
          clients.push(client);
          await waitConnected(client.socket);
          await hello(client, 't', { client: name });
          return client;
        };
        return { spies, connect, close: () => { for (const c of clients) c.close(); server.close(); } };
      }

      it('неизвестный проект или работа — bad_request, обработчик не вызван; методы без проекта не затронуты', async () => {
        const s = await readServer({ projects: [], works: [] });
        const remote = await s.connect('remote');
        let id = 170;
        for (const [method, params] of reads) {
          expect((await answer(remote, ++id, method, params)).error, method).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
          expect(s.spies[method], method).not.toHaveBeenCalled();
        }
        for (const method of ['works.list', 'host.info', 'providers.list']) {
          expect((await answer(remote, ++id, method, {})).error, method).toBeUndefined();
        }
        // Полный клиент проект не сверяет: те же вызовы доходят до обработчиков.
        const desktop = await s.connect('desktop');
        for (const [method, params] of reads) {
          expect((await answer(desktop, ++id, method, params)).error, method).toBeUndefined();
          expect(s.spies[method], method).toHaveBeenCalledTimes(1);
        }
        s.close();
      });

      it('известные проект и работа — обработчики вызваны; ref roles.list в чужую работу — bad_request', async () => {
        const s = await readServer({ projects: ['/p'], works: ['/p#w-01'] });
        const remote = await s.connect('remote');
        let id = 190;
        for (const [method, params] of reads) {
          expect((await answer(remote, ++id, method, params)).error, method).toBeUndefined();
          expect(s.spies[method], method).toHaveBeenCalledTimes(1);
        }
        expect((await answer(remote, ++id, 'roles.list', { projectPath: '/p', ref: { projectPath: '/other', workId: 'w-01', sessionId: 's-01' } })).error)
          .toMatchObject({ code: 'bad_request' });
        expect((await answer(remote, ++id, 'feed.snapshot', { ref: { ...ref, workId: 'w-02' }, scope: 'attention' })).error).toMatchObject({
          code: 'bad_request',
          message: 'unknown project or work',
        });
        // Правило «только `scope: 'attention'`» снято (A27): полный снимок ленты — тоже чтение экрана сессии.
        expect((await answer(remote, ++id, 'feed.snapshot', { ref })).error).toBeUndefined();
        expect(s.spies['roles.list']).toHaveBeenCalledTimes(1);
        expect(s.spies['feed.snapshot']).toHaveBeenCalledTimes(2);
        s.close();
      });
    });

    it('переключатель выключен после hello — следующий вызов получает unknown_method', async () => {
      const s = await launchServer({ enabled: true, open: true });
      const remote = await s.connect('remote');
      s.state.enabled = false;
      expect((await answer(remote.client, 150, 'rooms.send', letter)).error).toMatchObject({ code: 'unknown_method' });
      expect(s.spies['rooms.send']).not.toHaveBeenCalled();
      s.close();
    });
  });

  describe('сообщения агенту, новая работа, доверие к папке и согласия (A28, спека 4.2, правки 15)', () => {
    const ref = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
    const message = { ref, text: 'hello agent', submit: true, clientMsgId: 'msg-00000001' };
    const session = { projectPath: '/p', workId: 'w-01', provider: 'claude', label: 'fix', task: 'do it', parent: null };

    async function a28Server(options: { enabled: boolean; trustFails?: boolean; trustGate?: Promise<void> }) {
      const home = await tempHome();
      homes.push(home);
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
      // Порядок событий: запись доверия и запуск — в одном журнале.
      const order: string[] = [];
      const spies = {
        'sessions.create': vi.fn(async (params: { projectPath: string; workId: string | null }) => {
          order.push('launch');
          return { ref: { projectPath: params.projectPath, workId: params.workId ?? 'w-02', sessionId: 's-09' } };
        }),
        'pty.send': vi.fn(async () => ({ inserted: true, submitted: true })),
        'sessions.resume': vi.fn(async () => ({ ok: true })),
        'feed.interrupt': vi.fn(async () => ({ ok: true })),
        'sessions.stop': vi.fn(async () => ({ ok: true })),
        'sessions.close': vi.fn(async () => ({ ok: true })),
        'sessions.switchOptions': vi.fn(async () => ({ current: { provider: 'claude', available: true, reason: null }, targets: [], suggested: null, keeps: { rooms: 0, leads: [], owns: [], children: 0, unread: 0, worktree: null }, blockers: [] })),
        'sessions.switchAgent': vi.fn(async () => ({ outcome: 'started', carried: 'handover' })),
        'rooms.archive': vi.fn(async () => ({ ok: true })),
        'rooms.delete': vi.fn(async () => ({ ok: true })),
        'trust.check': vi.fn(async () => ({ trusted: false })),
        'consents.list': vi.fn(async () => ({ items: [] })),
        'consents.decide': vi.fn(async () => ({ applied: true, state: 'allowed' })),
        'feed.subscribe': vi.fn(async () => ({ ok: true })),
        'feed.unsubscribe': vi.fn(async () => ({ ok: true })),
      };
      const trustFolder = vi.fn(async (projectPath: string) => {
        if (options.trustFails === true) throw new HostError('internal', 'trust.json is not writable');
        order.push(`trust:${projectPath}`);
        await options.trustGate;
      });
      const unregistered = vi.fn();
      const state = { enabled: options.enabled };
      // Свежая карта для проверки сессии (критик A37a M1): по умолчанию s-01 спит.
      const sessionStates = new Map<string, { workArchived: boolean; lifecycle: string; live: boolean; engine: boolean }>([
        ['/p#w-01#s-01', { workArchived: false, lifecycle: 'sleeping', live: false, engine: false }],
      ]);
      // Свежая карта для проверки комнаты (A41a): по умолчанию r-01 обычная.
      const roomStates = new Map<string, { workArchived: boolean; autonomous: boolean }>([
        ['/p#w-01#r-01', { workArchived: false, autonomous: false }],
      ]);
      const server = createHostServer({
        context,
        token: 't',
        helloTimeoutMs: 5000,
        methodHandlers: spies as never,
        notificationHandlers: {},
        registerClient: () => {},
        unregisterClient: unregistered,
        remoteLaunch: {
          enabled: () => state.enabled,
          workOpen: (projectPath, workId) => projectPath === '/p' && workId === 'w-01',
          roomAutonomous: () => false,
          projectKnown: (projectPath) => projectPath === '/p',
          workKnown: (projectPath, workId) => projectPath === '/p' && (workId === 'w-01' || workId === 'w-00'),
          sessionKnown: (projectPath, workId, sessionId) => projectPath === '/p' && workId === 'w-01' && sessionId === 's-01',
          trustFolder,
          sessionState: async (projectPath, workId, sessionId) => sessionStates.get(`${projectPath}#${workId}#${sessionId}`) ?? null,
          roomState: async (projectPath, workId, roomId) => roomStates.get(`${projectPath}#${workId}#${roomId}`) ?? null,
        },
      });
      const socketPath = path.join(home, 'a28.sock');
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      const clients: TestClient[] = [];
      const connect = async (name: string) => {
        const client = connectRaw(socketPath);
        clients.push(client);
        await waitConnected(client.socket);
        const reply = await hello(client, 't', { client: name });
        return { client, methods: (reply.result as { methods: string[] }).methods };
      };
      return { spies, trustFolder, unregistered, order, state, sessionStates, roomStates, connect, close: () => { for (const c of clients) c.close(); server.close(); } };
    }

    it('переключатель выключен: pty.send, запуск с trustFolder и consents.decide — unknown_method и не в hello.methods; чтения открыты', async () => {
      const s = await a28Server({ enabled: false });
      const remote = await s.connect('remote');
      for (const name of ['pty.send', 'sessions.create', 'consents.decide']) expect(remote.methods, name).not.toContain(name);
      for (const name of ['consents.list', 'trust.check', 'feed.subscribe', 'feed.unsubscribe']) {
        expect(remote.methods, name).toContain(name);
      }
      expect((await answer(remote.client, 600, 'pty.send', message)).error).toMatchObject({ code: 'unknown_method' });
      expect((await answer(remote.client, 601, 'sessions.create', { ...session, trustFolder: true })).error).toMatchObject({ code: 'unknown_method' });
      // Согласия за тем же переключателем (критик M2, спека 4.2 правки 17): и Allow, и Deny.
      for (const decision of ['allow', 'deny']) {
        expect((await answer(remote.client, 602, 'consents.decide', { id: 'c-01', decision })).error, decision).toMatchObject({ code: 'unknown_method' });
      }
      expect((await answer(remote.client, 609, 'consents.decide', { id: 'c-01', decision: 'allow', enabled: [{ name: 'github', fingerprint: 'a'.repeat(64) }] })).error).toMatchObject({ code: 'unknown_method' });
      expect(s.spies['pty.send']).not.toHaveBeenCalled();
      expect(s.spies['sessions.create']).not.toHaveBeenCalled();
      expect(s.spies['consents.decide']).not.toHaveBeenCalled();
      expect(s.trustFolder).not.toHaveBeenCalled();
      expect((await answer(remote.client, 603, 'trust.check', { folder: '/p' })).error).toBeUndefined();
      expect((await answer(remote.client, 607, 'consents.list', {})).error).toBeUndefined();
      // Включили после hello — следующий вызов проходит; выключили — снова unknown_method.
      s.state.enabled = true;
      expect((await answer(remote.client, 604, 'pty.send', message)).error).toBeUndefined();
      s.state.enabled = false;
      expect((await answer(remote.client, 605, 'pty.send', message)).error).toMatchObject({ code: 'unknown_method' });
      expect(s.spies['pty.send']).toHaveBeenCalledTimes(1);
      // Окно переключатель не трогает.
      const desktop = await s.connect('desktop');
      expect(desktop.methods).toContain('pty.send');
      expect(desktop.methods).toContain('consents.decide');
      expect((await answer(desktop.client, 608, 'consents.decide', { id: 'c-01', decision: 'deny' })).error).toBeUndefined();
      expect((await answer(desktop.client, 606, 'pty.send', { ref: { projectPath: '/other', workId: 'w-09', sessionId: 's-09' }, text: 'x', submit: true })).error).toBeUndefined();
      s.close();
    });

    it('A37a: sessions.resume — за переключателем, правило параметров и известная работа до обработчика', async () => {
      const s = await a28Server({ enabled: false });
      const off = await s.connect('remote');
      expect(off.methods).not.toContain('sessions.resume');
      expect((await answer(off.client, 900, 'sessions.resume', { ref })).error).toMatchObject({ code: 'unknown_method' });
      expect(s.spies['sessions.resume']).not.toHaveBeenCalled();
      // Окно переключатель не трогает.
      const desktop = await s.connect('desktop');
      expect(desktop.methods).toContain('sessions.resume');
      expect((await answer(desktop.client, 901, 'sessions.resume', { ref: { projectPath: '/other', workId: 'w-09', sessionId: 's-09' } })).error).toBeUndefined();
      expect(s.spies['sessions.resume']).toHaveBeenCalledTimes(1);

      s.state.enabled = true;
      const remote = await s.connect('remote');
      expect(remote.methods).toContain('sessions.resume');
      expect((await answer(remote.client, 902, 'sessions.resume', { ref })).error).toBeUndefined();
      expect(s.spies['sessions.resume']).toHaveBeenLastCalledWith({ ref }, expect.anything());
      let id = 910;
      // Правило параметров: лишний ключ, нет поля `ref`, пустое поле — bad_request.
      for (const params of [
        { ref, extra: 1 },
        { ref: { ...ref, extra: 'x' } },
        {},
        { ref: { projectPath: '/p', workId: 'w-01' } },
        { ref: { ...ref, sessionId: '' } },
        { ref: { ...ref, workId: 7 } },
      ]) {
        expect((await answer(remote.client, ++id, 'sessions.resume', params)).error, JSON.stringify(params)).toMatchObject({ code: 'bad_request' });
      }
      // Чужой проект или работа — bad_request до обработчика.
      for (const target of [{ ...ref, projectPath: '/other' }, { ...ref, workId: 'w-99' }]) {
        expect((await answer(remote.client, ++id, 'sessions.resume', { ref: target })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
      }
      expect(s.spies['sessions.resume']).toHaveBeenCalledTimes(2);
      s.close();
    });

    it('A38a: меню сессии — за переключателем, правила параметров, известная работа и состояние сессии до обработчика', async () => {
      const MENU = ['feed.interrupt', 'sessions.stop', 'sessions.close', 'sessions.switchOptions', 'sessions.switchAgent'] as const;
      const sw = { ref, requestId: '0b6e5d3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f', provider: 'codex' };
      const paramsOf = (m: string): Record<string, unknown> => (m === 'sessions.switchAgent' ? sw : { ref });
      const s = await a28Server({ enabled: false });
      const off = await s.connect('remote');
      let id = 960;
      for (const m of MENU) {
        expect(off.methods, m).not.toContain(m);
        expect((await answer(off.client, ++id, m, paramsOf(m))).error, m).toMatchObject({ code: 'unknown_method' });
      }
      s.state.enabled = true;
      const remote = await s.connect('remote');
      s.sessionStates.set('/p#w-01#s-01', { workArchived: false, lifecycle: 'active', live: true, engine: false });
      for (const m of MENU) {
        expect(remote.methods, m).toContain(m);
        expect((await answer(remote.client, ++id, m, paramsOf(m))).error, m).toBeUndefined();
        for (const bad of [{ ...paramsOf(m), extra: 1 }, { ...paramsOf(m), ref: { ...ref, sessionId: '' } }]) {
          expect((await answer(remote.client, ++id, m, bad)).error, `${m} ${JSON.stringify(bad)}`).toMatchObject({ code: 'bad_request' });
        }
        for (const target of [{ ...ref, projectPath: '/other' }, { ...ref, workId: 'w-99' }]) {
          expect((await answer(remote.client, ++id, m, { ...paramsOf(m), ref: target })).error, m).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        }
        expect(s.spies[m], m).toHaveBeenCalledTimes(1);
      }
      expect((await answer(remote.client, ++id, 'sessions.switchAgent', { ...sw, force: true })).error).toMatchObject({ code: 'bad_request' });
      // Stop и Put to sleep — только идущей в хосте сессии; закрытая — conflict у всех; архивная работа — conflict.
      s.sessionStates.set('/p#w-01#s-01', { workArchived: false, lifecycle: 'sleeping', live: false, engine: false });
      for (const m of ['feed.interrupt', 'sessions.stop']) {
        expect((await answer(remote.client, ++id, m, { ref })).error, m).toMatchObject({ code: 'conflict', message: 'session is not running' });
      }
      expect((await answer(remote.client, ++id, 'sessions.close', { ref })).error).toBeUndefined();
      s.sessionStates.set('/p#w-01#s-01', { workArchived: false, lifecycle: 'closed', live: false, engine: false });
      for (const m of MENU) {
        expect((await answer(remote.client, ++id, m, paramsOf(m))).error, m).toMatchObject({ code: 'conflict', message: 'session is closed' });
      }
      s.sessionStates.set('/p#w-01#s-01', { workArchived: true, lifecycle: 'active', live: true, engine: false });
      for (const m of MENU) {
        expect((await answer(remote.client, ++id, m, paramsOf(m))).error, m).toMatchObject({ code: 'conflict', message: 'the work is archived' });
      }
      expect((await answer(remote.client, ++id, 'sessions.close', { ref: { ...ref, sessionId: 's-77' } })).error).toMatchObject({ code: 'bad_request', message: 'unknown session' });
      expect(s.spies['sessions.close']).toHaveBeenCalledTimes(2);
      for (const m of MENU) if (m !== 'sessions.close') expect(s.spies[m], m).toHaveBeenCalledTimes(1);
      // Окно этими правилами не ограничено.
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, ++id, 'sessions.stop', { ref })).error).toBeUndefined();
      expect((await answer(desktop.client, ++id, 'sessions.switchAgent', { ...sw, force: true })).error).toBeUndefined();
      s.close();
    });

    it('A41a: меню комнаты — за переключателем, правила параметров, ворота по свежей карте комнаты', async () => {
      const room = { projectPath: '/p', workId: 'w-01', roomId: 'r-01' };
      const archive = { ...room, stopSessions: false };
      const s = await a28Server({ enabled: false });
      const off = await s.connect('remote');
      let id = 1100;
      for (const [m, params] of [['rooms.archive', archive], ['rooms.delete', room]] as const) {
        expect(off.methods, m).not.toContain(m);
        expect((await answer(off.client, ++id, m, params)).error, m).toMatchObject({ code: 'unknown_method' });
      }
      s.state.enabled = true;
      const remote = await s.connect('remote');
      expect(remote.methods).toEqual(expect.arrayContaining(['rooms.archive', 'rooms.delete']));
      // Правила параметров: лишний ключ, пустая строка, нет или не boolean `stopSessions`.
      for (const bad of [{ ...archive, extra: 1 }, { ...archive, roomId: '' }, room, { ...room, stopSessions: 'no' }]) {
        expect((await answer(remote.client, ++id, 'rooms.archive', bad)).error, JSON.stringify(bad)).toMatchObject({ code: 'bad_request' });
      }
      for (const bad of [{ ...room, extra: 1 }, { ...room, roomId: '' }, archive]) {
        expect((await answer(remote.client, ++id, 'rooms.delete', bad)).error, JSON.stringify(bad)).toMatchObject({ code: 'bad_request' });
      }
      expect(s.spies['rooms.archive']).not.toHaveBeenCalled();
      expect(s.spies['rooms.delete']).not.toHaveBeenCalled();
      // Известная работа, но неизвестная комната / чужие проект и работа.
      expect((await answer(remote.client, ++id, 'rooms.archive', { ...archive, roomId: 'r-77' })).error).toMatchObject({ code: 'bad_request', message: 'unknown room' });
      expect((await answer(remote.client, ++id, 'rooms.delete', { ...room, roomId: 'r-77' })).error).toMatchObject({ code: 'bad_request', message: 'unknown room' });
      for (const target of [{ projectPath: '/other' }, { workId: 'w-99' }]) {
        expect((await answer(remote.client, ++id, 'rooms.delete', { ...room, ...target })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
      }
      // w-00 известна, но в её карте комнаты нет.
      expect((await answer(remote.client, ++id, 'rooms.delete', { ...room, workId: 'w-00' })).error).toMatchObject({ code: 'bad_request', message: 'unknown room' });
      // Обычная комната: обработчик зовётся с теми же параметрами, с `stopSessions` и без.
      expect((await answer(remote.client, ++id, 'rooms.archive', archive)).error).toBeUndefined();
      expect((await answer(remote.client, ++id, 'rooms.archive', { ...archive, stopSessions: true })).error).toBeUndefined();
      expect((await answer(remote.client, ++id, 'rooms.delete', room)).error).toBeUndefined();
      expect(s.spies['rooms.archive'].mock.calls.map(([p]) => p)).toEqual([archive, { ...archive, stopSessions: true }]);
      expect(s.spies['rooms.delete'].mock.calls.map(([p]) => p)).toEqual([room]);
      // Свежая карта: комната ушла в автономный прогон после снимка — conflict до обработчика; архивная работа — conflict.
      s.roomStates.set('/p#w-01#r-01', { workArchived: false, autonomous: true });
      for (const [m, params] of [['rooms.archive', archive], ['rooms.delete', room]] as const) {
        expect((await answer(remote.client, ++id, m, params)).error, m)
          .toMatchObject({ code: 'conflict', message: 'the phone does not change rooms of an autonomous run' });
      }
      s.roomStates.set('/p#w-01#r-01', { workArchived: true, autonomous: false });
      for (const [m, params] of [['rooms.archive', archive], ['rooms.delete', room]] as const) {
        expect((await answer(remote.client, ++id, m, params)).error, m).toMatchObject({ code: 'conflict', message: 'the work is archived' });
      }
      expect(s.spies['rooms.archive']).toHaveBeenCalledTimes(2);
      expect(s.spies['rooms.delete']).toHaveBeenCalledTimes(1);
      // Окно этими воротами не ограничено.
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, ++id, 'rooms.delete', room)).error).toBeUndefined();
      expect(s.spies['rooms.delete']).toHaveBeenCalledTimes(2);
      s.close();
    });

    it('критик A38a m2, m6: switchAgent — спящей или идущей; сессии движка с телефона не меняются, читаются', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      const sw = { ref, requestId: '0b6e5d3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f', provider: 'codex' };
      const set = (state: { lifecycle: string; live: boolean; engine?: boolean }) =>
        s.sessionStates.set('/p#w-01#s-01', { workArchived: false, engine: false, ...state });
      let id = 1000;
      for (const state of [{ lifecycle: 'pending', live: false }, { lifecycle: 'active', live: false }]) {
        set(state);
        expect((await answer(remote.client, ++id, 'sessions.switchAgent', sw)).error, state.lifecycle)
          .toMatchObject({ code: 'conflict', message: 'session is neither asleep nor running in this host' });
      }
      set({ lifecycle: 'sleeping', live: false });
      expect((await answer(remote.client, ++id, 'sessions.switchAgent', sw)).error).toBeUndefined();
      set({ lifecycle: 'active', live: true });
      expect((await answer(remote.client, ++id, 'sessions.switchAgent', { ...sw, requestId: '1b6e5d3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f' })).error).toBeUndefined();
      expect(s.spies['sessions.switchAgent']).toHaveBeenCalledTimes(2);
      // Сессия автономного движка (`workspace`): ни одно изменение, чтение целей замены — можно.
      for (const lifecycle of ['active', 'sleeping']) {
        set({ lifecycle, live: lifecycle === 'active', engine: true });
        for (const m of ['feed.interrupt', 'sessions.stop', 'sessions.close', 'sessions.resume', 'sessions.switchAgent']) {
          const params = m === 'sessions.switchAgent' ? sw : { ref };
          expect((await answer(remote.client, ++id, m, params)).error, `${lifecycle} ${m}`)
            .toMatchObject({ code: 'conflict', message: 'the phone does not change sessions of an autonomous run' });
        }
        expect((await answer(remote.client, ++id, 'sessions.switchOptions', { ref })).error).toBeUndefined();
      }
      for (const m of ['feed.interrupt', 'sessions.stop', 'sessions.close', 'sessions.resume']) expect(s.spies[m], m).not.toHaveBeenCalled();
      expect(s.spies['sessions.switchAgent']).toHaveBeenCalledTimes(2);
      s.close();
    });

    it('критик A37a M1, m1, m2: будить с телефона — только спящую сессию; иначе ошибка до обработчика, окно не ограничено', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      const set = (lifecycle: string, workArchived = false) => s.sessionStates.set('/p#w-01#s-01', { workArchived, lifecycle, live: false, engine: false });
      let id = 940;
      for (const lifecycle of ['active', 'pending']) {
        set(lifecycle);
        expect((await answer(remote.client, ++id, 'sessions.resume', { ref })).error, lifecycle).toMatchObject({ code: 'conflict', message: 'session is not asleep' });
      }
      set('closed');
      expect((await answer(remote.client, ++id, 'sessions.resume', { ref })).error).toMatchObject({ code: 'conflict', message: 'session is closed' });
      set('sleeping', true);
      expect((await answer(remote.client, ++id, 'sessions.resume', { ref })).error).toMatchObject({ code: 'conflict', message: 'the work is archived' });
      // Сессии нет в свежей карте (работа известна) — bad_request, не internal.
      expect((await answer(remote.client, ++id, 'sessions.resume', { ref: { ...ref, sessionId: 's-77' } })).error).toMatchObject({ code: 'bad_request', message: 'unknown session' });
      expect(s.spies['sessions.resume']).not.toHaveBeenCalled();
      set('sleeping');
      expect((await answer(remote.client, ++id, 'sessions.resume', { ref })).error).toBeUndefined();
      expect(s.spies['sessions.resume']).toHaveBeenCalledTimes(1);
      // Окно правилами телефона не ограничено.
      set('active');
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, ++id, 'sessions.resume', { ref })).error).toBeUndefined();
      expect(s.spies['sessions.resume']).toHaveBeenCalledTimes(2);
      s.close();
    });

    it('pty.send: только в сессию известного проекта; clientMsgId обязателен и у хоста, до обработчика не доходит', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      expect(remote.methods).toContain('pty.send');
      expect((await answer(remote.client, 610, 'pty.send', message)).error).toBeUndefined();
      // Мост пересылает параметры как есть (решение ведущего r-18): схема хоста отбрасывает ключ до обработчика.
      const withoutKey = { ref: message.ref, text: message.text, submit: message.submit };
      expect(s.spies['pty.send'].mock.calls[0]?.[0]).toEqual(withoutKey);
      expect((await answer(remote.client, 611, 'pty.send', withoutKey)).error).toMatchObject({ code: 'bad_request' });
      expect((await answer(remote.client, 612, 'pty.send', { ...message, submit: false })).error).toBeUndefined();
      expect(s.spies['pty.send']).toHaveBeenCalledTimes(2);

      const refused: Array<[string, unknown]> = [
        ['чужой проект', { ...message, ref: { ...ref, projectPath: '/other' } }],
        ['чужая работа', { ...message, ref: { ...ref, workId: 'w-00' } }],
        ['несуществующая сессия', { ...message, ref: { ...ref, sessionId: 's-99' } }],
      ];
      let id = 620;
      for (const [label, params] of refused) {
        expect((await answer(remote.client, ++id, 'pty.send', params)).error, label).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
      }
      // `ref` без `sessionId` отвергает уже схема метода.
      expect((await answer(remote.client, ++id, 'pty.send', { ...message, ref: { projectPath: '/p', workId: 'w-01' } })).error).toMatchObject({ code: 'bad_request' });
      for (const params of [{ ...message, clientMsgId: 'short' }, { ...message, extra: 1 }, { ...message, text: 'x'.repeat(16 * 1024 + 1) }]) {
        expect((await answer(remote.client, ++id, 'pty.send', params)).error).toMatchObject({ code: 'bad_request' });
      }
      expect(s.spies['pty.send']).toHaveBeenCalledTimes(2);
      s.close();
    });

    it('pty.send с телефона: строка оболочки (`!…`) — bad_request до обработчика; `/compact` и обычный текст проходят; окно не ограничено', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      let id = 640;
      for (const text of ['!echo test', '  !echo', 'привет\n!echo', '\x1b[31m!echo']) {
        const reply = await answer(remote.client, ++id, 'pty.send', { ...message, text });
        expect(reply.error, JSON.stringify(text)).toMatchObject({ code: 'bad_request', message: 'Shell commands cannot be sent from the phone' });
      }
      expect(s.spies['pty.send']).not.toHaveBeenCalled();
      for (const text of ['/compact', 'hello!', 'привет']) {
        expect((await answer(remote.client, ++id, 'pty.send', { ...message, text })).error, text).toBeUndefined();
      }
      expect(s.spies['pty.send']).toHaveBeenCalledTimes(3);
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, ++id, 'pty.send', { ...message, text: '!echo test' })).error).toBeUndefined();
      expect(s.spies['pty.send']).toHaveBeenCalledTimes(4);
      s.close();
    });

    it('sessions.create с workId: null — новая работа только в известном проекте', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      expect((await answer(remote.client, 630, 'sessions.create', { ...session, workId: null })).error).toBeUndefined();
      expect(s.spies['sessions.create']).toHaveBeenCalledTimes(1);
      expect(s.spies['sessions.create'].mock.calls[0]?.[0]).toMatchObject({ projectPath: '/p', workId: null });
      expect((await answer(remote.client, 631, 'sessions.create', { ...session, projectPath: '/other', workId: null })).error)
        .toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
      expect(s.spies['sessions.create']).toHaveBeenCalledTimes(1);
      s.close();
    });

    it('trustFolder: true — доверие до запуска; без ключа или false — без записи; отказ правилом — без записи', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      expect((await answer(remote.client, 640, 'sessions.create', { ...session, trustFolder: true })).error).toBeUndefined();
      expect(s.order).toEqual(['trust:/p', 'launch']);
      expect((await answer(remote.client, 641, 'sessions.create', { ...session, workId: null, trustFolder: true })).error).toBeUndefined();
      expect(s.order).toEqual(['trust:/p', 'launch', 'trust:/p', 'launch']);
      expect((await answer(remote.client, 642, 'sessions.create', { ...session, trustFolder: false })).error).toBeUndefined();
      expect((await answer(remote.client, 643, 'sessions.create', session)).error).toBeUndefined();
      expect(s.trustFolder).toHaveBeenCalledTimes(2);

      const refused: Array<[string, unknown]> = [
        ['чужой проект', { ...session, projectPath: '/other', trustFolder: true }],
        ['чужой проект, новая работа', { ...session, projectPath: '/other', workId: null, trustFolder: true }],
        ['архивная или чужая работа', { ...session, workId: 'w-00', trustFolder: true }],
        ['лишний ключ agent', { ...session, agent: 'x', trustFolder: true }],
        ['trustFolder не boolean', { ...session, trustFolder: 'yes' }],
        ['пустое имя', { ...session, label: '', trustFolder: true }],
      ];
      let id = 650;
      for (const [label, params] of refused) {
        expect((await answer(remote.client, ++id, 'sessions.create', params)).error, label).toMatchObject({ code: 'bad_request' });
      }
      expect(s.trustFolder).toHaveBeenCalledTimes(2);
      expect(s.spies['sessions.create']).toHaveBeenCalledTimes(4);
      // Окно ключ trustFolder не использует: у него свой trust.grant до запуска.
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, 660, 'sessions.create', { ...session, trustFolder: true })).error).toBeUndefined();
      expect(s.trustFolder).toHaveBeenCalledTimes(2);
      s.close();
    });

    it('доверие не записалось — запуска нет, телефон получает ошибку хоста', async () => {
      const s = await a28Server({ enabled: true, trustFails: true });
      const remote = await s.connect('remote');
      expect((await answer(remote.client, 670, 'sessions.create', { ...session, trustFolder: true })).error)
        .toMatchObject({ code: 'internal', message: 'trust.json is not writable' });
      expect(s.spies['sessions.create']).not.toHaveBeenCalled();
      s.close();
    });

    it('отказ роли отвечает bad_request с понятным сообщением, а не internal', async () => {
      const s = await a28Server({ enabled: true });
      s.spies['sessions.create']!.mockRejectedValueOnce(new RoleChoiceError('role-permissions-unavailable'));
      const desktop = await s.connect('desktop');
      expect((await answer(desktop.client, 661, 'sessions.create', session)).error)
        .toMatchObject({ code: 'bad_request', data: { reason: 'role-permissions-unavailable' }, message: expect.stringContaining('read-only') });
      s.close();
    });

    it('переключатель выключили, пока писалось доверие, — запуска нет, ответ unknown_method (критик m9)', async () => {
      let release!: () => void;
      const s = await a28Server({ enabled: true, trustGate: new Promise<void>((resolve) => { release = resolve; }) });
      const remote = await s.connect('remote');
      remote.client.send({ id: 690, method: 'sessions.create', params: { ...session, trustFolder: true } });
      await vi.waitFor(() => expect(s.trustFolder).toHaveBeenCalledTimes(1));
      s.state.enabled = false;
      release();
      expect((await collectUntil(remote.client, 690)).at(-1)?.error).toMatchObject({ code: 'unknown_method' });
      expect(s.spies['sessions.create']).not.toHaveBeenCalled();
      s.close();
    });

    it('телефон ушёл, пока писалось доверие, — запуска нет (критик m9)', async () => {
      let release!: () => void;
      const s = await a28Server({ enabled: true, trustGate: new Promise<void>((resolve) => { release = resolve; }) });
      const remote = await s.connect('remote');
      remote.client.send({ id: 691, method: 'sessions.create', params: { ...session, trustFolder: true } });
      await vi.waitFor(() => expect(s.trustFolder).toHaveBeenCalledTimes(1));
      remote.client.close();
      await vi.waitFor(() => expect(s.unregistered).toHaveBeenCalledTimes(1));
      release();
      // Ответ уходить некуда; ждём, пока цепочка после доверия отработает.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(s.spies['sessions.create']).not.toHaveBeenCalled();
      s.close();
    });

    it('trust.check — только для известного проекта; consents.decide от remote доходит до обработчика', async () => {
      const s = await a28Server({ enabled: true });
      const remote = await s.connect('remote');
      expect((await answer(remote.client, 680, 'trust.check', { folder: '/p' })).error).toBeUndefined();
      expect((await answer(remote.client, 681, 'trust.check', { folder: '/other' })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
      expect((await answer(remote.client, 682, 'trust.check', { folder: '/p/../other' })).error).toMatchObject({ code: 'bad_request' });
      expect(s.spies['trust.check']).toHaveBeenCalledTimes(1);
      expect((await answer(remote.client, 683, 'consents.list', {})).error).toBeUndefined();
      expect((await answer(remote.client, 684, 'consents.decide', { id: 'c-01', decision: 'allow' })).error).toBeUndefined();
      expect((await answer(remote.client, 685, 'consents.decide', { id: 'c-02', decision: 'deny' })).error).toBeUndefined();
      expect((await answer(remote.client, 686, 'consents.decide', { id: 'c-03', decision: 'maybe' })).error).toMatchObject({ code: 'bad_request' });
      // Правило A28 (критик m6): только `id` вида `c-NN` и `decision`.
      expect((await answer(remote.client, 687, 'consents.decide', { id: 'x-1', decision: 'allow' })).error).toMatchObject({ code: 'bad_request' });
      expect((await answer(remote.client, 688, 'consents.decide', { id: 'c-04', decision: 'allow', by: 'window' })).error).toMatchObject({ code: 'bad_request' });
      expect(s.spies['consents.decide']).toHaveBeenCalledTimes(2);
      // A36a: `enabled` — только с `allow`, не больше 200 пар, у пары строго `name` и sha256-hex `fingerprint`.
      const fp = 'a'.repeat(64);
      const enabled = [{ name: 'github', fingerprint: fp }];
      expect((await answer(remote.client, 690, 'consents.decide', { id: 'c-05', decision: 'allow', enabled })).error).toBeUndefined();
      expect(s.spies['consents.decide']).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c-05', decision: 'allow', enabled }), expect.anything());
      for (const [n, params] of [
        [691, { id: 'c-06', decision: 'deny', enabled }],
        [692, { id: 'c-06', decision: 'allow', enabled: [{ ...enabled[0], command: 'npx x' }] }],
        [693, { id: 'c-06', decision: 'allow', enabled: [{ name: 'github', fingerprint: 'F'.repeat(64) }] }],
        [694, { id: 'c-06', decision: 'allow', enabled: Array.from({ length: 201 }, (_, i) => ({ name: `s${i}`, fingerprint: fp })) }],
      ] as const) {
        expect((await answer(remote.client, n, 'consents.decide', params)).error, String(n)).toMatchObject({ code: 'bad_request' });
      }
      expect(s.spies['consents.decide']).toHaveBeenCalledTimes(3);
      // Ревизия карточки — с `allow` и с `deny`; дробная или отрицательная — bad_request.
      expect((await answer(remote.client, 695, 'consents.decide', { id: 'c-07', decision: 'deny', revision: 3 })).error).toBeUndefined();
      expect((await answer(remote.client, 696, 'consents.decide', { id: 'c-07', decision: 'deny', revision: 0 })).error).toMatchObject({ code: 'bad_request' });
      expect(s.spies['consents.decide']).toHaveBeenCalledTimes(4);
      // Лента субагента с телефона не читается (критик m5): правило отказывает до обработчика.
      expect((await answer(remote.client, 689, 'feed.snapshot', { ref, agentId: 'a1' })).error).toMatchObject({ code: 'bad_request' });
      s.close();
    });
  });

  describe('живой хост', () => {
    async function project(): Promise<{ dir: string; workId: string; sessions: string[] }> {
      const dir = await mkdtemp(path.join(tmpdir(), 'parley-remote-launch-'));
      projects.push(dir);
      const map = await createWork(dir, { title: 'Работа' });
      const sessions: string[] = [];
      await updateMap(dir, map.work.id, (current) => {
        sessions.push(addSession(current, { provider: 'claude', label: 'a', task: 't' }).id);
        sessions.push(addSession(current, { provider: 'claude', label: 'b', task: 't' }).id);
      });
      return { dir, workId: map.work.id, sessions };
    }

    /** Живой автономный план комнаты (A41a, b-023): `active`, без попыток и операций. */
    function activeAutonomousPlan(roomId: string): never {
      const sha = 'a'.repeat(40);
      return {
        id: 'pl-01', roomId, rev: 1, mode: 'autonomous', status: 'active', goal: 'Implement', backlog: [],
        acceptedAt: '2026-11-03T00:00:00.000Z', completedAt: null, cancelledAt: null, completionSummary: null,
        items: [{ id: 1, title: 'Implement', owner: 'engine', verifier: 'engine', scope: 'src', after: [], criteria: ['Works'], status: 'ready', evidence: null, note: null, log: [] }],
        autonomous: {
          criteriaVersion: { 1: 1 }, checks: [], coverage: { 1: { 0: ['verifier'] } },
          budget: { limits: { attemptsPerItem: 3, repairWaves: 3, minutesPerAttempt: 30, sessions: 10, concurrent: 4 }, spent: { attempts: 0, repairWaves: 0, sessions: 0, verifiers: 0, minutes: 0, launches: 0 }, reservations: [] },
          integration: { branch: 'integration/pl-01', baseSha: sha, verifiedHead: sha, candidateHead: null, queue: [], suspended: null },
          attempts: [], ops: [], halted: null, seq: { attempt: 0, receipt: 0, check: 0, op: 0 },
        },
      } as never;
    }

    async function connectAs(home: string, token: string, name: string): Promise<{ client: TestClient; methods: string[] }> {
      const client = connectRaw(hostPaths(home).socket);
      await waitConnected(client.socket);
      const reply = await hello(client, token, { client: name });
      return { client, methods: (reply.result as { methods: string[] }).methods };
    }

    /** Ждёт, пока хост прочитает работу: до этого запуск в неё — bad_request. */
    async function waitWork(client: TestClient, workId: string): Promise<void> {
      const deadline = Date.now() + 10_000;
      for (let id = 5000; ; id++) {
        const reply = await answer(client, id, 'works.list', {});
        if (JSON.stringify(reply.result ?? null).includes(`"${workId}"`)) return;
        if (Date.now() > deadline) throw new Error('host did not read the work');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    it('включено: сессия и комната создаются, письмо уходит; чужой проект и архивная работа — bad_request', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const remote = await connectAs(home, token, 'remote');
        for (const name of LAUNCH) expect(remote.methods).toContain(name);
        await waitWork(remote.client, p.workId);

        const created = await answer(remote.client, 200, 'sessions.create', {
          projectPath: p.dir, workId: p.workId, provider: 'claude', label: 'from phone', task: 'task', parent: null,
        });
        expect(created.error).toBeUndefined();
        expect((created.result as { ref: SessionRef }).ref).toMatchObject({ projectPath: p.dir, workId: p.workId });

        const room = await answer(remote.client, 201, 'rooms.create', {
          projectPath: p.dir, workId: p.workId, title: 'Phone room', members: p.sessions, lead: p.sessions[0], quiet: true, mode: 'free',
        });
        expect(room.error).toBeUndefined();
        const { roomId } = room.result as { roomId: string };

        const sent = await answer(remote.client, 202, 'rooms.send', {
          projectPath: p.dir, workId: p.workId, roomId, to: [], text: 'the task', kind: 'note',
        });
        expect(sent.error).toBeUndefined();
        expect((sent.result as { messageId: string }).messageId).toBeTruthy();

        const foreign = await mkdtemp(path.join(tmpdir(), 'parley-remote-foreign-'));
        projects.push(foreign);
        // Чтения (критик W11): своя работа читается, чужой путь — bad_request.
        expect((await answer(remote.client, 210, 'context.messages', { projectPath: p.dir, workId: p.workId, roomId })).error).toBeUndefined();
        expect((await answer(remote.client, 211, 'roles.list', { projectPath: p.dir })).error).toBeUndefined();
        expect((await answer(remote.client, 212, 'context.messages', { projectPath: foreign, workId: p.workId, roomId: null })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        expect((await answer(remote.client, 213, 'roles.list', { projectPath: foreign })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        expect((await answer(remote.client, 203, 'sessions.create', {
          projectPath: foreign, workId: p.workId, provider: 'claude', label: 'x', task: '', parent: null,
        })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        expect((await answer(remote.client, 204, 'rooms.create', {
          projectPath: p.dir, workId: 'w-99', title: 'x', members: p.sessions,
        })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });

        // Комната снятого режима Autonomous только читается: письмо в неё не уходит ни с телефона, ни из окна.
        await updateMap(p.dir, p.workId, (current) => {
          const target = current.rooms.find((entry) => entry.id === roomId);
          if (target) target.mode = 'autonomous';
        });
        const autonomousDeadline = Date.now() + 10_000;
        for (let id = 250; ; id++) {
          const reply = await answer(remote.client, id, 'rooms.send', {
            projectPath: p.dir, workId: p.workId, roomId, to: [], text: 'steer', kind: 'note',
          });
          if (reply.error?.message === 'the phone cannot write into an autonomous room') break;
          if (Date.now() > autonomousDeadline) throw new Error('the autonomous room stayed open for the phone');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const desktop = await connectAs(home, token, 'desktop');
        expect((await answer(desktop.client, 290, 'rooms.send', {
          projectPath: p.dir, workId: p.workId, roomId, to: [], text: 'from the window', kind: 'note',
        })).error).toMatchObject({ code: 'bad_request', message: expect.stringContaining('read-only') });
        expect((await answer(desktop.client, 205, 'works.setStatus', { projectPath: p.dir, workId: p.workId, status: 'archived' })).error).toBeUndefined();
        const deadline = Date.now() + 10_000;
        for (let id = 300; ; id++) {
          const reply = await answer(remote.client, id, 'rooms.send', {
            projectPath: p.dir, workId: p.workId, roomId, to: [], text: 'late', kind: 'note',
          });
          if (reply.error?.message === 'unknown project or work') break;
          if (Date.now() > deadline) throw new Error('archived work stayed open for the phone');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        // Архивная работа закрыта для запуска, но читается: телефон видит архивные работы в проекции.
        expect((await answer(remote.client, 399, 'context.messages', { projectPath: p.dir, workId: p.workId, roomId })).error).toBeUndefined();
        remote.client.close();
        desktop.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
      }
    }, 40_000);

    it('A28: новая работа с задачей и доверием к папке, pty.send только в свою сессию, trust.check только своего проекта', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const remote = await connectAs(home, token, 'remote');
        expect(remote.methods).toContain('pty.send');
        await waitWork(remote.client, p.workId);
        const foreign = await mkdtemp(path.join(tmpdir(), 'parley-remote-foreign-'));
        projects.push(foreign);

        // Отказ правилом (чужой проект) — записи доверия нет.
        expect((await answer(remote.client, 700, 'sessions.create', {
          projectPath: foreign, workId: null, provider: 'claude', label: 'x', task: 'task', parent: null, trustFolder: true,
        })).error).toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        expect(await listTrust(parleyHome())).toEqual([]);

        const created = await answer(remote.client, 701, 'sessions.create', {
          projectPath: p.dir, workId: null, provider: 'claude', label: 'from phone', task: 'the phone task', parent: null, trustFolder: true,
        });
        expect(created.error).toBeUndefined();
        const { ref } = created.result as { ref: SessionRef };
        expect(ref.workId).not.toBe(p.workId);
        expect(await listTrust(parleyHome())).toEqual([expect.objectContaining({ folder: await trustKey(p.dir), by: 'phone' })]);
        // Агент новой работы уходит с задачей, а не пустым.
        const fresh = (await readMap(p.dir, ref.workId)).sessions.find((entry) => entry.id === ref.sessionId);
        expect(fresh).toMatchObject({ task: 'the phone task', label: 'from phone', provider: 'claude' });

        expect((await answer(remote.client, 702, 'trust.check', { folder: p.dir })).result).toEqual({ trusted: true });
        expect((await answer(remote.client, 703, 'trust.check', { folder: foreign })).error).toMatchObject({ code: 'bad_request' });

        const message = { text: 'hi', submit: true, clientMsgId: 'phone-msg-0001' };
        // Своя сессия: вызов доходит до обработчика и получает тот же ответ, что окно (сессия не запущена — `not_found`).
        const own = { projectPath: p.dir, workId: p.workId, sessionId: p.sessions[0] };
        const sent = await answer(remote.client, 704, 'pty.send', { ...message, ref: own });
        const desktop = await connectAs(home, token, 'desktop');
        const fromWindow = await answer(desktop.client, 707, 'pty.send', { text: 'hi', submit: true, ref: own });
        expect(sent.error?.message).not.toBe('unknown project or work');
        expect(sent.error ?? null).toEqual(fromWindow.error ?? null);
        expect((await answer(remote.client, 705, 'pty.send', { ...message, ref: { projectPath: p.dir, workId: p.workId, sessionId: 's-99' } })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        expect((await answer(remote.client, 706, 'pty.send', { ...message, ref: { projectPath: foreign, workId: p.workId, sessionId: p.sessions[0] } })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown project or work' });
        // Архивная работа закрыта для сообщений явно (критик s-199, нит): та же сессия — bad_request, у окна — как раньше.
        expect((await answer(desktop.client, 708, 'works.setStatus', { projectPath: p.dir, workId: p.workId, status: 'archived' })).error).toBeUndefined();
        const deadline = Date.now() + 10_000;
        for (let id = 720; ; id++) {
          const reply = await answer(remote.client, id, 'pty.send', { ...message, ref: own });
          if (reply.error?.message === 'unknown project or work') break;
          if (Date.now() > deadline) throw new Error('archived work stayed open for agent messages');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect((await answer(desktop.client, 709, 'pty.send', { text: 'hi', submit: true, ref: own })).error?.message).not.toBe('unknown project or work');
        desktop.client.close();
        remote.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
      }
    }, 40_000);

    it('смена remoteCreate закрывает сокеты клиентов remote, полный клиент не тронут; новый hello — с новым списком', async () => {
      const { home, token } = await boot();
      const desktop = await connectAs(home, token, 'desktop');
      const first = await connectAs(home, token, 'remote');
      for (const name of LAUNCH) expect(first.methods).toContain(name);

      // То же значение — не смена: соединение остаётся.
      expect((await answer(desktop.client, 400, 'settings.set', { key: 'remoteCreate', value: '1' })).error).toBeUndefined();
      expect((await answer(first.client, 401, 'host.info', {})).error).toBeUndefined();

      expect((await answer(desktop.client, 402, 'settings.set', { key: 'remoteCreate', value: '0' })).error).toBeUndefined();
      await waitClosed(first.client.socket, 2000);
      expect((await answer(desktop.client, 403, 'host.info', {})).error).toBeUndefined();

      const second = await connectAs(home, token, 'remote');
      for (const name of [...LAUNCH, 'pty.send']) expect(second.methods).not.toContain(name);
      expect(second.methods).toContain('providers.list');
      expect(second.methods).toContain('trust.check');
      expect(second.methods).toContain('roles.list');
      expect((await answer(second.client, 404, 'rooms.send', {
        projectPath: '/p', workId: 'w-01', roomId: 'r-01', to: [], text: 'x', kind: 'note',
      })).error).toMatchObject({ code: 'unknown_method' });

      expect((await answer(desktop.client, 405, 'settings.set', { key: 'remoteCreate', value: '1' })).error).toBeUndefined();
      await waitClosed(second.client.socket, 2000);
      const third = await connectAs(home, token, 'remote');
      for (const name of [...LAUNCH, 'pty.send']) expect(third.methods).toContain(name);
      third.client.close();
      desktop.client.close();
    });

    it('лимит запусков хоста срабатывает для remote так же, как для окна', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const desktop = await connectAs(home, token, 'desktop');
        expect((await answer(desktop.client, 500, 'settings.set', { key: 'workConcurrent', value: '1' })).error).toBeUndefined();
        const remote = await connectAs(home, token, 'remote');
        await waitWork(remote.client, p.workId);
        const params = (label: string) => ({ projectPath: p.dir, workId: p.workId, provider: 'claude', label, task: '', parent: null });

        expect((await answer(remote.client, 501, 'sessions.create', params('one'))).error).toBeUndefined();
        const fromPhone = await answer(remote.client, 502, 'sessions.create', params('two'));
        const fromWindow = await answer(desktop.client, 503, 'sessions.create', params('three'));
        expect(fromPhone.error).toMatchObject({ code: 'conflict', data: { code: 'resource-budget' } });
        expect(fromWindow.error).toMatchObject({ code: fromPhone.error?.code, data: { code: 'resource-budget', reason: fromPhone.error?.data?.['reason'] } });
        remote.client.close();
        desktop.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
      }
    }, 40_000);

    it('A37a: sessions.resume с телефона — спящий Claude с не решёнными серверами .mcp.json удержан карточкой project-mcp', async () => {
      // Решения Claude читаются из дома человека: пустой дом, чтобы настройки машины не решили за карточку.
      const saved = { home: process.env['HOME'], config: process.env['CLAUDE_CONFIG_DIR'] };
      const userHome = await mkdtemp(path.join(tmpdir(), 'parley-remote-user-'));
      projects.push(userHome);
      process.env['HOME'] = userHome;
      delete process.env['CLAUDE_CONFIG_DIR'];
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const sessionId = p.sessions[0]!;
        await updateMap(p.dir, p.workId, (current) => {
          const target = current.sessions.find((entry) => entry.id === sessionId);
          if (target) target.lifecycle = 'sleeping';
        });
        await writeFile(path.join(p.dir, '.mcp.json'), JSON.stringify({ mcpServers: { github: { type: 'stdio', command: 'node', args: ['gh.js'] } } }));
        const remote = await connectAs(home, token, 'remote');
        expect(remote.methods).toContain('sessions.resume');
        await waitWork(remote.client, p.workId);
        const ref = { projectPath: p.dir, workId: p.workId, sessionId };

        expect((await answer(remote.client, 800, 'sessions.resume', { ref })).error).toBeUndefined();
        const listed = await answer(remote.client, 801, 'consents.list', {});
        const cards = (listed.result as { items: Array<Record<string, unknown>> }).items;
        expect(cards).toHaveLength(1);
        expect(cards[0]).toMatchObject({
          kind: 'project-mcp',
          requestedBy: { source: 'resume', workId: p.workId },
          servers: [expect.objectContaining({ name: 'github' })],
        });
        const map = await readMap(p.dir, p.workId);
        expect(map.sessions.find((entry) => entry.id === sessionId)?.lifecycle).toBe('sleeping');
        remote.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
        if (saved.home === undefined) delete process.env['HOME'];
        else process.env['HOME'] = saved.home;
        if (saved.config !== undefined) process.env['CLAUDE_CONFIG_DIR'] = saved.config;
      }
    }, 40_000);

    it('A41a: меню комнаты на живом хосте — настоящий roomState читает свежую карту; автономный прогон, сессия движка и живой план — conflict', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const [s1, s2] = p.sessions as [string, string];
        const rooms: Record<string, string> = {};
        await updateMap(p.dir, p.workId, (current) => {
          for (const name of ['plain', 'late', 'engine', 'plan', 'gone', 'del']) {
            rooms[name] = addRoom(current, { title: name, creator: 'human', members: [s1, s2], lead: s1 }).id;
          }
        });
        const remote = await connectAs(home, token, 'remote');
        await waitWork(remote.client, p.workId);
        const target = (name: string) => ({ projectPath: p.dir, workId: p.workId, roomId: rooms[name]! });
        const room = async (name: string) => (await readMap(p.dir, p.workId)).rooms.find((entry) => entry.id === rooms[name]);

        // Неизвестная комната и чужая работа.
        expect((await answer(remote.client, 900, 'rooms.archive', { ...target('plain'), roomId: 'r-99', stopSessions: false })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown room' });
        expect((await answer(remote.client, 901, 'rooms.delete', { ...target('plain'), roomId: 'r-99' })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown room' });

        // Комната стала автономной после снимка хоста: ворота читают файл, не снимок.
        await updateMap(p.dir, p.workId, (current) => {
          current.rooms.find((entry) => entry.id === rooms['late'])!.mode = 'autonomous';
        });
        for (const [id, method, params] of [
          [902, 'rooms.archive', { ...target('late'), stopSessions: true }],
          [903, 'rooms.delete', target('late')],
        ] as const) {
          expect((await answer(remote.client, id, method, params)).error, method)
            .toMatchObject({ code: 'conflict', message: 'the phone does not change rooms of an autonomous run' });
        }
        expect(await room('late')).toBeDefined();

        // M1 критика: сессия движка (`workspace`) в свободной комнате — архив со `stopSessions` её не усыпляет.
        await updateMap(p.dir, p.workId, (current) => {
          const member = current.sessions.find((entry) => entry.id === s1)!;
          member.lifecycle = 'active';
          member.workspace = { kind: 'artifacts', path: path.join(p.dir, 'review') } as never;
          const only = addRoom(current, { title: 'engine-only', creator: 'human', members: [s1], lead: s1 });
          rooms['engine'] = only.id;
        });
        for (const [id, method, params] of [
          [904, 'rooms.archive', { ...target('engine'), stopSessions: true }],
          [905, 'rooms.archive', { ...target('engine'), stopSessions: false }],
          [906, 'rooms.delete', target('engine')],
          // Комната с обычной и движковой сессией — тоже: усыпить пришлось бы и вторую вместе с первой.
          [907, 'rooms.archive', { ...target('plain'), stopSessions: true }],
        ] as const) {
          expect((await answer(remote.client, id, method, params)).error, `${id} ${method}`)
            .toMatchObject({ code: 'conflict', message: 'the phone does not change rooms of an autonomous run' });
        }
        const afterEngine = await readMap(p.dir, p.workId);
        expect(afterEngine.sessions.find((entry) => entry.id === s1)?.lifecycle).toBe('active');
        expect(afterEngine.rooms.find((entry) => entry.id === rooms['engine'])?.archivedAt ?? null).toBeNull();
        // Сессия движка закрыта — она прогоном не считается.
        await updateMap(p.dir, p.workId, (current) => {
          current.sessions.find((entry) => entry.id === s1)!.lifecycle = 'closed';
        });

        // Живой автономный план в комнате с обычным режимом (режим понизили после Go).
        await updateMap(p.dir, p.workId, (current) => {
          current.plans.push(activeAutonomousPlan(rooms['plan']!));
        });
        expect((await answer(remote.client, 908, 'rooms.delete', target('plan'))).error)
          .toMatchObject({ code: 'conflict', message: 'the phone does not change rooms of an autonomous run' });
        await updateMap(p.dir, p.workId, (current) => {
          const plan = current.plans.find((entry) => entry.id === 'pl-01')!;
          plan.status = 'cancelled';
          plan.autonomous!.ops = [{ key: 'op-0001', kind: 'cleanup', attemptId: null, payload: { purpose: 'cancellation' }, state: 'intended', at: '2026-11-03T00:00:00.000Z', settledAt: null, result: null }];
        });
        expect((await answer(remote.client, 909, 'rooms.delete', target('plan'))).error).toMatchObject({ code: 'conflict' });
        await updateMap(p.dir, p.workId, (current) => {
          current.plans.find((entry) => entry.id === 'pl-01')!.autonomous!.ops = [];
        });
        expect((await answer(remote.client, 910, 'rooms.delete', target('plan'))).error).toBeUndefined();
        expect(await room('plan')).toBeUndefined();

        // Обычная комната: архив и удаление меняют карту; архивную комнату удалить можно.
        expect((await answer(remote.client, 911, 'rooms.archive', { ...target('gone'), stopSessions: false })).error).toBeUndefined();
        expect((await room('gone'))?.archivedAt).toEqual(expect.any(String));
        expect((await answer(remote.client, 912, 'rooms.delete', target('gone'))).error).toBeUndefined();
        expect(await room('gone')).toBeUndefined();
        expect((await answer(remote.client, 913, 'rooms.delete', target('del'))).error).toBeUndefined();
        expect(await room('del')).toBeUndefined();

        // Архивная работа: conflict сразу, без host.notice.
        await updateMap(p.dir, p.workId, (current) => {
          current.work.status = 'archived';
        });
        for (const [id, method, params] of [
          [914, 'rooms.archive', { ...target('plain'), stopSessions: false }],
          [915, 'rooms.delete', target('plain')],
        ] as const) {
          const seen = await collectUntil((remote.client.send({ id, method, params }), remote.client), id);
          expect(seen.at(-1)?.error, method).toMatchObject({ code: 'conflict', message: 'the work is archived' });
          expect(seen.some((message) => message.event === 'host.notice'), method).toBe(false);
        }
        expect(await room('plain')).toBeDefined();
        remote.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
      }
    }, 40_000);

    it('b-023: rooms.create с телефона на живом хосте — участник автономного прогона остаётся в своей комнате; архивная автономная комната с законченным прогоном не держит', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const [engine, auto] = p.sessions as [string, string];
        const ids: Record<string, string> = {};
        const rooms: Record<string, string> = {};
        await updateMap(p.dir, p.workId, (current) => {
          for (const label of ['plan', 'old', 'free']) ids[label] = addSession(current, { provider: 'claude', label, task: 't' }).id;
          const member = current.sessions.find((entry) => entry.id === engine)!;
          member.lifecycle = 'active';
          member.workspace = { kind: 'artifacts', path: path.join(p.dir, 'review') } as never;
          rooms['engine'] = addRoom(current, { title: 'engine', creator: 'human', members: [engine], lead: engine }).id;
          const autonomous = addRoom(current, { title: 'auto', creator: 'human', members: [auto], lead: auto });
          autonomous.mode = 'autonomous';
          rooms['auto'] = autonomous.id;
          rooms['plan'] = addRoom(current, { title: 'plan', creator: 'human', members: [ids['plan']!], lead: ids['plan']! }).id;
          // Прогон кончился: комната в архиве, сессий движка в ней нет, живого плана нет — держит только режим.
          const old = addRoom(current, { title: 'old', creator: 'human', members: [ids['old']!], lead: ids['old']! });
          old.mode = 'autonomous';
          old.archivedAt = '2026-11-04T00:00:00.000Z';
          rooms['old'] = old.id;
          current.plans.push(activeAutonomousPlan(rooms['plan']!));
        });
        const remote = await connectAs(home, token, 'remote');
        await waitWork(remote.client, p.workId);
        const create = (id: number, members: string[]) =>
          answer(remote.client, id, 'rooms.create', { projectPath: p.dir, workId: p.workId, title: `phone ${id}`, members, quiet: true });
        const roomsOf = async (session: string) =>
          (await readMap(p.dir, p.workId)).rooms.filter((room) => room.members.includes(session)).map((room) => room.id);

        // (a) сессия движка, (b) участник комнаты в режиме autonomous, (c) участник комнаты с живым автономным планом:
        // conflict, и карта та же — участник в своей комнате, второй участник никуда не ушёл.
        for (const [id, member, own] of [[950, engine, 'engine'], [951, auto, 'auto'], [952, ids['plan']!, 'plan']] as const) {
          expect((await create(id, [member, ids['free']!])).error, member)
            .toMatchObject({ code: 'conflict', message: 'the phone does not change sessions of an autonomous run' });
          expect(await roomsOf(member), member).toEqual([rooms[own]]);
        }
        expect(await roomsOf(ids['free']!)).toEqual([]);
        expect((await readMap(p.dir, p.workId)).rooms).toHaveLength(4);

        // (d) обычный участник и (e) участник архивной автономной комнаты с законченным прогоном: комната создаётся.
        const made = await create(953, [ids['free']!, ids['old']!]);
        expect(made.error).toBeUndefined();
        const { roomId } = made.result as { roomId: string };
        expect(await roomsOf(ids['free']!)).toEqual([roomId]);
        expect(await roomsOf(ids['old']!)).toEqual([roomId]);
        remote.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
      }
    }, 40_000);

    it('критик A37a m4: Codex с телефона удержан доверием к папке; не спящая, закрытая сессия и архивная работа — conflict без запуска', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      process.env['PARLEY_CODEX_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        let codex = '';
        await updateMap(p.dir, p.workId, (current) => {
          codex = addSession(current, { provider: 'codex', label: 'c', task: 't' }).id;
          const lifecycles: Record<string, string> = { [codex]: 'sleeping', [p.sessions[0]!]: 'active', [p.sessions[1]!]: 'closed' };
          for (const entry of current.sessions) if (lifecycles[entry.id]) entry.lifecycle = lifecycles[entry.id] as never;
        });
        const remote = await connectAs(home, token, 'remote');
        await waitWork(remote.client, p.workId);
        const refOf = (sessionId: string) => ({ projectPath: p.dir, workId: p.workId, sessionId });

        expect((await answer(remote.client, 820, 'sessions.resume', { ref: refOf(p.sessions[0]!) })).error)
          .toMatchObject({ code: 'conflict', message: 'session is not asleep' });
        expect((await answer(remote.client, 821, 'sessions.resume', { ref: refOf(p.sessions[1]!) })).error)
          .toMatchObject({ code: 'conflict', message: 'session is closed' });
        expect((await answer(remote.client, 822, 'sessions.resume', { ref: refOf('s-99') })).error)
          .toMatchObject({ code: 'bad_request', message: 'unknown session' });

        expect((await answer(remote.client, 823, 'sessions.resume', { ref: refOf(codex) })).error).toBeUndefined();
        const cards = ((await answer(remote.client, 824, 'consents.list', {})).result as { items: Array<Record<string, unknown>> }).items;
        expect(cards).toEqual([expect.objectContaining({ kind: 'folder-trust', requestedBy: expect.objectContaining({ source: 'resume' }) })]);
        expect((await readMap(p.dir, p.workId)).sessions.find((entry) => entry.id === codex)?.lifecycle).toBe('sleeping');

        // Архивная работа: conflict сразу, без host.notice о сбое запуска.
        await updateMap(p.dir, p.workId, (current) => {
          current.work.status = 'archived';
        });
        const seen = await collectUntil((remote.client.send({ id: 825, method: 'sessions.resume', params: { ref: refOf(codex) } }), remote.client), 825);
        expect(seen.at(-1)?.error).toMatchObject({ code: 'conflict', message: 'the work is archived' });
        expect(seen.some((message) => message.event === 'host.notice')).toBe(false);
        remote.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
        delete process.env['PARLEY_CODEX_BIN'];
      }
    }, 40_000);

    it('критик A38a m7: switchAgent с телефона — Codex без доверия к папке удержан карточкой; force хост отвергает', async () => {
      process.env['PARLEY_CLAUDE_BIN'] = STUB;
      process.env['PARLEY_CODEX_BIN'] = STUB;
      try {
        const { home, token } = await boot();
        const p = await project();
        const sessionId = p.sessions[0]!;
        await updateMap(p.dir, p.workId, (current) => {
          const target = current.sessions.find((entry) => entry.id === sessionId);
          if (target) target.lifecycle = 'sleeping';
        });
        const remote = await connectAs(home, token, 'remote');
        await waitWork(remote.client, p.workId);
        const ref = { projectPath: p.dir, workId: p.workId, sessionId };
        const sw = { ref, requestId: '0b6e5d3c-1a2b-4c3d-8e9f-0a1b2c3d4e5f', provider: 'codex' };
        expect((await answer(remote.client, 840, 'sessions.switchAgent', { ...sw, force: true })).error).toMatchObject({ code: 'bad_request' });
        expect((await answer(remote.client, 841, 'sessions.switchOptions', { ref })).error).toBeUndefined();
        const switched = await answer(remote.client, 842, 'sessions.switchAgent', sw);
        expect(switched.error).toBeUndefined();
        expect(switched.result).toMatchObject({ outcome: 'held' });
        const cards = ((await answer(remote.client, 843, 'consents.list', {})).result as { items: Array<Record<string, unknown>> }).items;
        expect(cards).toEqual([expect.objectContaining({ kind: 'folder-trust' })]);
        expect((await readMap(p.dir, p.workId)).sessions.find((entry) => entry.id === sessionId)?.provider).toBe('codex');
        remote.client.close();
      } finally {
        delete process.env['PARLEY_CLAUDE_BIN'];
        delete process.env['PARLEY_CODEX_BIN'];
      }
    }, 40_000);

    it('A38a: Close с телефона закрывает спящую сессию, повторный Close — conflict; Stop и Put to sleep не идущей — conflict', async () => {
      const { home, token } = await boot();
      const p = await project();
      const sessionId = p.sessions[0]!;
      await updateMap(p.dir, p.workId, (current) => {
        const target = current.sessions.find((entry) => entry.id === sessionId);
        if (target) target.lifecycle = 'sleeping';
      });
      const remote = await connectAs(home, token, 'remote');
      await waitWork(remote.client, p.workId);
      const ref = { projectPath: p.dir, workId: p.workId, sessionId };
      for (const [n, m] of [[830, 'feed.interrupt'], [831, 'sessions.stop']] as const) {
        expect((await answer(remote.client, n, m, { ref })).error, m).toMatchObject({ code: 'conflict', message: 'session is not running' });
      }
      expect((await answer(remote.client, 832, 'sessions.close', { ref })).error).toBeUndefined();
      expect((await readMap(p.dir, p.workId)).sessions.find((entry) => entry.id === sessionId)?.lifecycle).toBe('closed');
      expect((await answer(remote.client, 833, 'sessions.close', { ref })).error).toMatchObject({ code: 'conflict', message: 'session is closed' });
      // Удаление с телефона по-прежнему закрыто.
      expect((await answer(remote.client, 834, 'sessions.delete', { ref })).error).toMatchObject({ code: 'unknown_method' });
      remote.client.close();
    }, 40_000);
  });
});

describe('платный голос за «Speak answers»: гейт только для voice.session.prepare', () => {
  const VOICE = ['jobs.submit', 'jobs.get', 'jobs.cancel', 'jobs.ackInline', 'voice.session.close', 'voice.usage.get'];

  async function voiceServer(initial: boolean) {
    const home = await tempHome();
    homes.push(home);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
    const spies = Object.fromEntries([...VOICE, 'voice.session.prepare'].map((name) => [name, vi.fn(async () => ({ ok: true }))]));
    const state = { on: initial };
    const server = createHostServer({
      context,
      token: 't',
      helloTimeoutMs: 5000,
      methodHandlers: spies as never,
      notificationHandlers: {},
      registerClient: () => {},
      unregisterClient: () => {},
      phoneVoice: () => state.on,
    });
    const socketPath = path.join(home, 'voice.sock');
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const clients: TestClient[] = [];
    const connect = async (name: string) => {
      const client = connectRaw(socketPath);
      clients.push(client);
      await waitConnected(client.socket);
      const reply = await hello(client, 't', { client: name });
      return { client, methods: (reply.result as { methods: string[] }).methods };
    };
    const ask = async (client: TestClient, id: number, method: string, params: unknown): Promise<RawMessage> => {
      client.send({ id, method, params });
      for (;;) {
        const message = await client.next();
        if (message.id === id) return message;
      }
    };
    const close = () => {
      for (const client of clients) client.close();
      server.close();
    };
    return { spies, state, connect, ask, close };
  }

  it('выключено: prepare нет в hello.methods, прямой вызов — unknown_method, обработчик не вызван; остальные voice и jobs открыты; desktop видит всё', async () => {
    const s = await voiceServer(false);
    const remote = await s.connect('remote');
    expect(remote.methods).not.toContain('voice.session.prepare');
    for (const name of VOICE) expect(remote.methods, name).toContain(name);
    expect((await s.ask(remote.client, 1, 'voice.session.prepare', { sdp: 'v=0' })).error).toMatchObject({ code: 'unknown_method' });
    expect(s.spies['voice.session.prepare']).not.toHaveBeenCalled();
    expect((await s.ask(remote.client, 2, 'voice.usage.get', {})).error).toBeUndefined();

    const desktop = await s.connect('desktop');
    expect(desktop.methods).toContain('voice.session.prepare');
    s.close();
  });

  it('включено: prepare в hello.methods и вызов доходит; лишний ключ — bad_request до обработчика', async () => {
    const s = await voiceServer(true);
    const remote = await s.connect('remote');
    expect(remote.methods).toContain('voice.session.prepare');
    expect((await s.ask(remote.client, 1, 'voice.session.prepare', { sdp: 'v=0' })).error).toBeUndefined();
    expect(s.spies['voice.session.prepare']).toHaveBeenCalledTimes(1);
    expect((await s.ask(remote.client, 2, 'voice.session.prepare', { sdp: 'v=0', apiKey: 'sk-x' })).error).toMatchObject({ code: 'bad_request' });
    expect((await s.ask(remote.client, 3, 'jobs.submit', { text: 't', idempotencyKey: 'k', correlation: { mode: 'text' }, origin: 'island' })).error).toMatchObject({ code: 'bad_request' });
    expect(s.spies['voice.session.prepare']).toHaveBeenCalledTimes(1);
    expect(s.spies['jobs.submit']).not.toHaveBeenCalled();
    s.close();
  });

  it('VO-14: голос и jobs вне списка отвергаются хостом', async () => {
    const s = await voiceServer(true);
    const remote = await s.connect('remote');
    let id = 10;
    for (const method of ['voice.settings.set', 'voice.key.set', 'jobs.list', 'jobs.retry', 'assistant.ask']) {
      id += 1;
      expect((await s.ask(remote.client, id, method, {})).error, method).toMatchObject({ code: 'unknown_method' });
    }
    s.close();
  });

  it('настоящий хост: без assistant.configure «Speak answers» выключен, prepare для remote закрыт, остальное голосовое открыто', async () => {
    const { home, token } = await boot();
    const socket = connectRaw(hostPaths(home).socket);
    await waitConnected(socket.socket);
    const methods = ((await hello(socket, token, { client: 'remote' })).result as { methods: string[] }).methods;
    expect(methods).not.toContain('voice.session.prepare');
    for (const name of ['voice.session.close', 'voice.usage.get', 'jobs.submit', 'jobs.get', 'cards.list']) expect(methods, name).toContain(name);
    socket.close();
  });

  const configure = (speak: boolean) => ({ enabled: false, provider: null, model: null, language: 'en', voiceModel: null, speak });
  const remoteMethods = async (home: string, token: string): Promise<{ client: TestClient; methods: string[] }> => {
    const client = connectRaw(hostPaths(home).socket);
    await waitConnected(client.socket);
    return { client, methods: ((await hello(client, token, { client: 'remote' })).result as { methods: string[] }).methods };
  };
  const call = async (client: TestClient, id: number, method: string, params: unknown): Promise<RawMessage> => {
    client.send({ id, method, params });
    for (;;) {
      const message = await client.next();
      if (message.id === id) return message;
    }
  };

  it('настоящий хост: speak: true от desktop открывает prepare новым remote; ключа нет — no_key', async () => {
    const { home, token } = await boot();
    const desktop = connectRaw(hostPaths(home).socket);
    await waitConnected(desktop.socket);
    await hello(desktop, token, { client: 'desktop' });
    expect((await call(desktop, 1, 'assistant.configure', configure(true))).error).toBeUndefined();

    const remote = await remoteMethods(home, token);
    expect(remote.methods).toContain('voice.session.prepare');
    const reply = await call(remote.client, 2, 'voice.session.prepare', { sdp: 'v=0' });
    expect(reply.error).toBeUndefined();
    expect(reply.result).toMatchObject({ ok: false, code: 'no_key' });
    remote.client.close();
    desktop.close();
  });

  it('настоящий хост: смена speak через assistant.configure закрывает открытые remote-соединения', async () => {
    const { home, token } = await boot();
    const desktop = connectRaw(hostPaths(home).socket);
    await waitConnected(desktop.socket);
    await hello(desktop, token, { client: 'desktop' });

    const first = await remoteMethods(home, token);
    expect((await call(desktop, 1, 'assistant.configure', configure(true))).error).toBeUndefined();
    await waitClosed(first.client.socket);

    const second = await remoteMethods(home, token);
    expect(second.methods).toContain('voice.session.prepare');
    // Повтор того же значения соединений не трогает.
    expect((await call(desktop, 2, 'assistant.configure', configure(true))).error).toBeUndefined();
    expect(second.client.socket.destroyed).toBe(false);
    expect((await call(desktop, 3, 'assistant.configure', configure(false))).error).toBeUndefined();
    await waitClosed(second.client.socket);
    desktop.close();
  });
});

describe('cards.decide за переключателем remoteCreate, cards.list открыт', () => {
  async function cardsServer(initial: boolean) {
    const home = await tempHome();
    homes.push(home);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const context = { version: 'test', log, liveSessions: () => 0 } as unknown as HostContext;
    const spies = {
      'cards.decide': vi.fn(async () => ({ applied: true, error: null, reason: 'applied' })),
      'cards.list': vi.fn(async () => ({ cards: [] })),
    };
    const state = { enabled: initial };
    const server = createHostServer({
      context,
      token: 't',
      helloTimeoutMs: 5000,
      methodHandlers: spies as never,
      notificationHandlers: {},
      registerClient: () => {},
      unregisterClient: () => {},
      remoteLaunch: {
        enabled: () => state.enabled,
        workOpen: () => true,
        roomAutonomous: () => false,
        projectKnown: () => true,
        workKnown: () => true,
        sessionKnown: () => true,
        trustFolder: async () => {},
        sessionState: async () => null,
        roomState: async () => null,
      },
    });
    const socketPath = path.join(home, 'cards.sock');
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = connectRaw(socketPath);
    await waitConnected(client.socket);
    const methods = ((await hello(client, 't', { client: 'remote' })).result as { methods: string[] }).methods;
    const ask = async (id: number, method: string, params: unknown): Promise<RawMessage> => {
      client.send({ id, method, params });
      for (;;) {
        const message = await client.next();
        if (message.id === id) return message;
      }
    };
    return { spies, methods, ask, close: () => { client.close(); server.close(); } };
  }
  const decide = { cardId: 'p1', revision: 1, choice: 'send' };

  it('выключен: cards.decide нет в hello.methods и вызов — unknown_method; cards.list открыт', async () => {
    const s = await cardsServer(false);
    expect(s.methods).not.toContain('cards.decide');
    expect(s.methods).toContain('cards.list');
    expect((await s.ask(1, 'cards.decide', decide)).error).toMatchObject({ code: 'unknown_method' });
    expect(s.spies['cards.decide']).not.toHaveBeenCalled();
    expect((await s.ask(2, 'cards.list', {})).error).toBeUndefined();
    s.close();
  });

  it('включён: cards.decide в hello.methods и доходит до обработчика; cards.list открыт', async () => {
    const s = await cardsServer(true);
    expect(s.methods).toContain('cards.decide');
    expect(s.methods).toContain('cards.list');
    expect((await s.ask(1, 'cards.decide', decide)).error).toBeUndefined();
    expect(s.spies['cards.decide']).toHaveBeenCalledTimes(1);
    expect((await s.ask(2, 'cards.list', {})).error).toBeUndefined();
    s.close();
  });
});
