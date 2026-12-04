import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpScope, McpServerRecord } from '@parley/core';
import { recordDefaults } from '@parley/core';
import {
  DEFAULT_CRASH_LIMIT,
  DEFAULT_CRASH_WINDOW_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  McpPool,
  McpPoolError,
} from './pool.js';
import type {
  McpLease,
  McpPoolContext,
  McpPoolOptions,
  McpPoolStatus,
  McpPoolStatusEvent,
} from './pool.js';
import { startHttpFixture } from '../../test/fixtures/mcp/http-server.mjs';

/**
 * T2.2: пул MCP-подключений (§4.3) — ключи по scope, ленивое подключение, простой, падение
 * и статус `failing`. Часы фальшивые (Date и setTimeout): простой и окно падений считаются
 * по ним, а дочерние процессы и каналы живут на настоящем времени.
 * Фикстура — `test/fixtures/mcp/stdio-server.mjs`: `probe` отдаёт cwd/env/pid процесса,
 * аргумент `exit` роняет сервер.
 */

const STDIO_FIXTURE = fileURLToPath(
  new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url),
);

// Настоящий setTimeout, захваченный до подмены часов: паузы для реальных событий процессов.
const realSetTimeout = setTimeout;

interface ProbeInfo {
  pid: number;
  cwd: string;
  env: Record<string, string>;
}

function stdioRecord(id: string, scope: McpScope): McpServerRecord {
  const transport = {
    kind: 'stdio' as const,
    command: process.execPath,
    args: [STDIO_FIXTURE],
    env: {},
  };
  return {
    id,
    title: `Пуловая фикстура ${id}`,
    transport,
    auth: 'none',
    ...recordDefaults(transport),
    scope,
    fingerprint: `fp-${id}`,
  };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM — процесс жив, ESRCH — его нет.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function sleepReal(ms: number): Promise<void> {
  return new Promise((resolve) => {
    realSetTimeout(() => resolve(), ms);
  });
}

/** Ждёт реального ухода процесса: закрытие транспорта идёт по настоящему времени. */
async function waitProcessGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!processAlive(pid)) {
      return;
    }
    await sleepReal(20);
  }
  throw new Error(`process ${pid} is still alive`);
}

describe('McpPool', () => {
  let pool: McpPool | null = null;
  let statusEvents: McpPoolStatusEvent[] = [];
  let resolveRecords: McpServerRecord[] = [];
  let resolveMap: Record<string, string>;
  let dirA: string;
  let dirB: string;

  function makePool(idleTimeoutMs?: number): McpPool {
    const options: McpPoolOptions = {
      resolveValues: async (record) => {
        resolveRecords.push(record);
        return { ...resolveMap };
      },
      onStatus: (event) => {
        statusEvents.push(event);
      },
    };
    if (idleTimeoutMs !== undefined) {
      options.idleTimeoutMs = idleTimeoutMs;
    }
    const created = new McpPool(options);
    pool = created;
    return created;
  }

  function ctx(sessionId: string, cwd = dirA, projectDir = dirA): McpPoolContext {
    return { sessionId, projectDir, cwd };
  }

  async function probe(lease: McpLease): Promise<ProbeInfo> {
    return lease.invoke(async (connection) => {
      const result = await connection.client.callTool({ name: 'probe' });
      const block = (result.content as Array<{ type: string; text?: string }>)[0];
      return JSON.parse(block?.text ?? '{}') as ProbeInfo;
    });
  }

  /** Зовёт probe с аргументом exit: вызов не завершается, а возвращает причину падения. */
  async function crashWith(lease: McpLease, code: number): Promise<unknown> {
    return lease
      .invoke(async (connection) => {
        await connection.client.callTool({ name: 'probe', arguments: { exit: code } });
      })
      .then(() => null)
      .catch((cause: unknown) => cause);
  }

  function statusesFor(serverId: string): McpPoolStatus[] {
    return statusEvents.filter((event) => event.serverId === serverId).map((event) => event.status);
  }

  function nextStatus(
    target: McpPool,
    status: McpPoolStatus,
    serverId: string,
  ): Promise<McpPoolStatusEvent> {
    return new Promise((resolve) => {
      const unsubscribe = target.onStatus((event) => {
        if (event.status === status && event.serverId === serverId) {
          unsubscribe();
          resolve(event);
        }
      });
    });
  }

  beforeEach(() => {
    statusEvents = [];
    resolveRecords = [];
    resolveMap = { PARLEY_POOL_TEST: 'pool-value' };
    dirA = realpathSync(mkdtempSync(join(tmpdir(), 'parley-pool-a-')));
    dirB = realpathSync(mkdtempSync(join(tmpdir(), 'parley-pool-b-')));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(async () => {
    if (pool !== null) {
      await pool.close();
      pool = null;
    }
    vi.useRealTimers();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  describe('ключи и scope (key) (§4.3)', () => {
    it('подключается лениво: одновременные acquire одного ключа — одно соединение', async () => {
      const target = makePool();
      const record = stdioRecord('pool-lazy', 'session');

      // Два acquire в одном тике: второй ждёт первое подключение, а не запускает второй процесс.
      const firstPromise = target.acquire(record, ctx('s-1'));
      const secondPromise = target.acquire(record, ctx('s-1'));
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      expect(resolveRecords).toHaveLength(1);
      expect(second.connection).toBe(first.connection);
      expect(statusesFor('pool-lazy')).toEqual(['connecting', 'ready']);
      expect(statusEvents.every((event) => event.scopeKey === 's-1')).toBe(true);

      const fromFirst = await probe(first);
      const fromSecond = await probe(second);
      expect(fromSecond.pid).toBe(fromFirst.pid);
      // Значения — от resolveValues, cwd — из контекста (папка сессии).
      expect(fromFirst.env['PARLEY_POOL_TEST']).toBe('pool-value');
      expect(fromFirst.cwd).toBe(dirA);
      expect(resolveRecords[0]?.id).toBe('pool-lazy');

      first.release();
      second.release();
    });

    it('scope=session — процесс на сессию, scope=project — на проект, scope=shared — один', async () => {
      const target = makePool();
      const sessionRecord = stdioRecord('pool-session', 'session');
      const projectRecord = stdioRecord('pool-project', 'project');
      const sharedRecord = stdioRecord('pool-shared', 'shared');

      const a1 = await target.acquire(sessionRecord, ctx('s-1'));
      const a2 = await target.acquire(sessionRecord, ctx('s-2'));
      expect(a2.connection).not.toBe(a1.connection);
      const pidA1 = (await probe(a1)).pid;
      const pidA2 = (await probe(a2)).pid;
      expect(pidA2).not.toBe(pidA1);

      // Две сессии одного проекта — одно соединение; cwd второго контекста игнорируется.
      const p1 = await target.acquire(projectRecord, ctx('s-1', dirA, dirA));
      const p2 = await target.acquire(projectRecord, ctx('s-2', dirB, dirA));
      expect(p2.connection).toBe(p1.connection);
      const pidProject = (await probe(p1)).pid;
      expect((await probe(p2)).pid).toBe(pidProject);

      // Другой проект — отдельное соединение того же сервера.
      const p3 = await target.acquire(projectRecord, ctx('s-3', dirA, dirB));
      expect(p3.connection).not.toBe(p1.connection);
      expect((await probe(p3)).pid).not.toBe(pidProject);
      expect(resolveRecords.filter((record) => record.id === 'pool-project')).toHaveLength(2);

      const sh1 = await target.acquire(sharedRecord, ctx('s-1'));
      const sh2 = await target.acquire(sharedRecord, ctx('s-9', dirB, dirB));
      expect(sh2.connection).toBe(sh1.connection);
      expect(statusEvents.find((event) => event.serverId === 'pool-shared')?.scopeKey).toBe('*');

      for (const lease of [a1, a2, p1, p2, p3, sh1, sh2]) {
        lease.release();
      }
    });

    it('HTTP-транспорт получает значения как заголовки, shared-ключ один для всех', async () => {
      const fixture = await startHttpFixture();
      try {
        resolveMap = { 'x-parley-pool': 'yes' };
        const transport = { kind: 'http' as const, url: fixture.url, headers: {} };
        const record: McpServerRecord = {
          id: 'pool-http',
          title: 'Пуловая http-фикстура',
          transport,
          auth: 'none',
          ...recordDefaults(transport),
          fingerprint: 'fp-pool-http',
        };
        const target = makePool();
        const lease = await target.acquire(record, ctx('s-1'));
        const tools = await lease.invoke((connection) => connection.listTools());
        expect(tools.map((tool) => tool.name)).toContain('ping');
        expect(fixture.seen.headers?.['x-parley-pool']).toBe('yes');
        // Scope http по умолчанию — shared: ключ `*`, вторая сессия делит соединение.
        const other = await target.acquire(record, ctx('s-2'));
        expect(other.connection).toBe(lease.connection);
        lease.release();
        other.release();

        const closedSeen = nextStatus(target, 'idle-closed', 'pool-http');
        await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS);
        await closedSeen;
        expect(statusesFor('pool-http').filter((status) => status === 'idle-closed')).toHaveLength(
          1,
        );
      } finally {
        await fixture.close();
      }
    });
  });

  describe('простой и закрытие (§4.3)', () => {
    it('простой закрывает соединение и процесс; следующий acquire переподключается', async () => {
      const target = makePool();
      const record = stdioRecord('pool-idle', 'session');
      const first = await target.acquire(record, ctx('s-1'));
      const pid = (await probe(first)).pid;
      first.release();

      const closedSeen = nextStatus(target, 'idle-closed', 'pool-idle');
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS - 1);
      expect(statusEvents.some((event) => event.status === 'idle-closed')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const closed = await closedSeen;
      expect(closed.scopeKey).toBe('s-1');
      expect(await waitProcessGone(pid)).toBeUndefined();

      const second = await target.acquire(record, ctx('s-1'));
      expect(second.connection).not.toBe(first.connection);
      const retry = await probe(second);
      expect(retry.pid).not.toBe(pid);
      second.release();
    });

    it('таймер простоя настраивается', async () => {
      const target = makePool(1000);
      const record = stdioRecord('pool-custom', 'session');
      const lease = await target.acquire(record, ctx('s-1'));
      const pid = (await probe(lease)).pid;
      lease.release();

      const closedSeen = nextStatus(target, 'idle-closed', 'pool-custom');
      await vi.advanceTimersByTimeAsync(1000);
      await closedSeen;
      expect(await waitProcessGone(pid)).toBeUndefined();
    });

    it('арендованное соединение простым не закрывается', async () => {
      const target = makePool();
      const record = stdioRecord('pool-busy', 'session');
      const lease = await target.acquire(record, ctx('s-1'));
      // Три периода простоя: аренда держится — таймера нет, процесс жив.
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS * 3);
      const info = await probe(lease);
      expect(statusEvents.filter((event) => event.status === 'idle-closed')).toHaveLength(0);

      const closedSeen = nextStatus(target, 'idle-closed', 'pool-busy');
      lease.release();
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS);
      await closedSeen;
      expect(await waitProcessGone(info.pid)).toBeUndefined();
    });

    it('withConnection отдаёт результат и освобождает аренду сразу', async () => {
      const target = makePool();
      const record = stdioRecord('pool-with', 'session');
      const info = await target.withConnection(record, ctx('s-1'), async (connection) => {
        const result = await connection.client.callTool({ name: 'probe' });
        const block = (result.content as Array<{ type: string; text?: string }>)[0];
        return JSON.parse(block?.text ?? '{}') as ProbeInfo;
      });
      expect(info.cwd).toBe(dirA);
      // Аренда отпущена в finally: таймер простоя вооружён и закрывает процесс.
      const closedSeen = nextStatus(target, 'idle-closed', 'pool-with');
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS);
      await closedSeen;
      expect(await waitProcessGone(info.pid)).toBeUndefined();
    });

    it('closeSession закрывает соединения сессии и проект без других держателей', async () => {
      const target = makePool();
      const sessionRecord = stdioRecord('pool-close', 'session');
      const projectRecord = stdioRecord('pool-close-proj', 'project');

      const s1 = await target.acquire(sessionRecord, ctx('s-1'));
      const s2 = await target.acquire(sessionRecord, ctx('s-2'));
      const p1 = await target.acquire(projectRecord, ctx('s-1'));
      const p2 = await target.acquire(projectRecord, ctx('s-2'));
      expect(p2.connection).toBe(p1.connection);
      const pidS1 = (await probe(s1)).pid;
      const pidS2 = (await probe(s2)).pid;
      const pidProject = (await probe(p1)).pid;

      await target.closeSession('s-1');
      // Сессионное соединение s-1 закрыто; проектным ещё пользуется s-2 — они живы.
      expect(await waitProcessGone(pidS1)).toBeUndefined();
      expect(
        statusEvents
          .filter((event) => event.serverId === 'pool-close' && event.scopeKey === 's-1')
          .map((event) => event.status),
      ).toEqual(['connecting', 'ready', 'idle-closed']);
      expect(processAlive(pidS2)).toBe(true);
      expect(processAlive(pidProject)).toBe(true);
      expect((await probe(s2)).pid).toBe(pidS2);
      expect((await probe(p2)).pid).toBe(pidProject);

      await target.closeSession('s-2');
      expect(await waitProcessGone(pidS2)).toBeUndefined();
      expect(await waitProcessGone(pidProject)).toBeUndefined();
    });
  });

  describe('падения и статус failing (§4.3)', () => {
    it('падение даёт ошибку текущему вызову; следующий acquire переподключается', async () => {
      const target = makePool();
      const record = stdioRecord('pool-crash', 'session');
      const context = ctx('s-1');
      const lease = await target.acquire(record, context);
      const pid = (await probe(lease)).pid;

      const cause = await lease
        .invoke(async (connection) => {
          await connection.client.callTool({
            name: 'probe',
            arguments: { exit: 3, tail: 'boom-marker' },
          });
          return 'unreachable';
        })
        .then(() => null)
        .catch((error: unknown) => error);

      expect(cause).toBeInstanceOf(McpPoolError);
      const error = cause as McpPoolError;
      expect(error.kind).toBe('crashed');
      expect(error.serverId).toBe('pool-crash');
      expect(error.scopeKey).toBe('s-1');
      expect(error.exitCode).toBe(3);
      expect(error.stderrTail).toContain('boom-marker');
      // §4.3: `server <id> exited (code …): <хвост stderr>`.
      expect(error.message).toContain('server pool-crash exited (code 3)');
      expect(error.message).toContain('boom-marker');
      lease.release();
      expect(processAlive(pid)).toBe(false);

      const again = await target.acquire(record, context);
      expect(again.connection).not.toBe(lease.connection);
      const retry = await probe(again);
      expect(retry.pid).not.toBe(pid);
      again.release();

      expect(statusesFor('pool-crash')).toEqual([
        'connecting',
        'ready',
        'crashed',
        'connecting',
        'ready',
      ]);
      expect(target.failingReason('pool-crash')).toBeUndefined();
    });

    it('аренда после падения возвращает ту же ошибку, не трогая мёртвое соединение', async () => {
      const target = makePool();
      const record = stdioRecord('pool-dead-lease', 'session');
      const lease = await target.acquire(record, ctx('s-1'));
      const first = await crashWith(lease, 7);
      expect(first).toBeInstanceOf(McpPoolError);
      const second = await probe(lease).catch((error: unknown) => error);
      expect(second).toBeInstanceOf(McpPoolError);
      expect(second).toBe(first);
      lease.release();
    });

    it('три падения за окно дают failing; acquire отказывает до resetStatus', async () => {
      const target = makePool();
      const record = stdioRecord('pool-failing', 'session');
      const context = ctx('s-1');
      for (const code of [1, 2, 3]) {
        const lease = await target.acquire(record, context);
        const error = await crashWith(lease, code);
        expect(error).toBeInstanceOf(McpPoolError);
        lease.release();
        // Между падениями меньше окна — считается серия.
        if (code < DEFAULT_CRASH_LIMIT) {
          await vi.advanceTimersByTimeAsync(60_000);
        }
      }
      expect(target.failingReason('pool-failing')).toContain(
        `crashed ${DEFAULT_CRASH_LIMIT} times`,
      );
      expect(statusesFor('pool-failing')).toContain('failing');

      const refused = await target
        .acquire(record, context)
        .then(() => null)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(McpPoolError);
      expect((refused as McpPoolError).kind).toBe('failing');
      expect((refused as McpPoolError).message).toContain('server pool-failing is failing');
      // Пока статус отказной, новых подключений пул не запускает.
      expect(resolveRecords.filter((r) => r.id === 'pool-failing')).toHaveLength(3);

      // Окно прошло — статус остаётся до повторной проверки в настройках.
      await vi.advanceTimersByTimeAsync(DEFAULT_CRASH_WINDOW_MS * 2);
      expect(target.failingReason('pool-failing')).toBeDefined();

      await target.resetStatus('pool-failing');
      expect(target.failingReason('pool-failing')).toBeUndefined();
      const lease = await target.acquire(record, context);
      const info = await probe(lease);
      expect(info.pid).toBeGreaterThan(0);
      lease.release();
    });

    it('падения за пределами окна не считаются', async () => {
      const target = makePool();
      const record = stdioRecord('pool-window', 'session');
      const context = ctx('s-1');

      const l1 = await target.acquire(record, context);
      expect(await crashWith(l1, 1)).toBeInstanceOf(McpPoolError);
      l1.release();
      await vi.advanceTimersByTimeAsync(3 * 60_000);

      const l2 = await target.acquire(record, context);
      expect(await crashWith(l2, 2)).toBeInstanceOf(McpPoolError);
      l2.release();
      // Ещё три минуты: первое падение выпало из пятиминутного окна.
      await vi.advanceTimersByTimeAsync(3 * 60_000);

      const l3 = await target.acquire(record, context);
      expect(await crashWith(l3, 3)).toBeInstanceOf(McpPoolError);
      l3.release();

      expect(target.failingReason('pool-window')).toBeUndefined();
      expect(statusesFor('pool-window')).not.toContain('failing');
      const l4 = await target.acquire(record, context);
      expect((await probe(l4)).pid).toBeGreaterThan(0);
      l4.release();
    });

    it('шум в stdout (не-JSON строки) — не падение: соединение живое', async () => {
      const target = makePool();
      const record = stdioRecord('pool-noise', 'session');
      const lease = await target.acquire(record, ctx('s-1'));

      // Сервер печатает три не-JSON строки в протокольный stdout: SDK зовёт на каждую
      // onerror и читает дальше — соединение живо, помечать его crashed нельзя (ревью s-760).
      await lease.invoke((connection) =>
        connection.client.callTool({
          name: 'probe',
          arguments: { noise: 'banner line 1\nlog: not json\n***' },
        }),
      );

      // Каталог и последующие вызовы работают, crashed и отказного failing нет.
      const tools = await lease.invoke((connection) => connection.listTools());
      expect(tools.map((tool) => tool.name)).toEqual(['probe']);
      expect((await probe(lease)).pid).toBeGreaterThan(0);
      expect(statusesFor('pool-noise')).toEqual(['connecting', 'ready']);
      expect(target.failingReason('pool-noise')).toBeUndefined();

      // Соединение то же — шум его не закрыл, переподключения не было.
      const again = await target.acquire(record, ctx('s-1'));
      expect(again.connection).toBe(lease.connection);
      lease.release();
      again.release();
    });

    it('битая команда — ошибка acquire, следующий acquire retry-ит', async () => {
      const target = makePool();
      const record = stdioRecord('pool-bad', 'session');
      record.transport = {
        kind: 'stdio',
        command: '/nonexistent/parley-mcp-fixture',
        args: [],
        env: {},
      };
      const context = ctx('s-1');

      const refused = await target
        .acquire(record, context)
        .then(() => null)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(Error);
      expect(target.failingReason('pool-bad')).toBeUndefined();
      // Упавшее подключение не попало в карту: повтор возможен сразу.
      const retry = await target
        .acquire(record, context)
        .then(() => 'opened')
        .catch(() => 'again');
      expect(retry).toBe('again');

      record.transport = {
        kind: 'stdio',
        command: process.execPath,
        args: [STDIO_FIXTURE],
        env: {},
      };
      const lease = await target.acquire(record, context);
      expect((await probe(lease)).pid).toBeGreaterThan(0);
      lease.release();
    });
  });
});
