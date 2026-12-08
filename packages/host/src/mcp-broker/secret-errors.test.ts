/**
 * Фикс Ф4 (аудит MCP-реестра, пункт 6): значения секретов записи (`env`, `headers`) не попадают в
 * текст ошибок, которые получает агент: сбой подключения stdio, падение живого соединения, ответ
 * HTTP-сервера с телом ошибки. Реестр и секреты — во временном PARLEY_HOME.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSession, createWork, fingerprint, recordDefaults, updateMap, updateRegistry } from '@parley/core';
import type { McpServerRecord } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { createLog } from '../log.js';
import { startLeakyHttpFixture } from '../../test/fixtures/mcp/leaky-http-server.mjs';
import { scrubErrorText } from './connection.js';
import { createSessionMcpBroker } from './session-tools.js';

const LEAKY_STDIO = fileURLToPath(new URL('../../test/fixtures/mcp/leaky-stdio-server.mjs', import.meta.url));
const SECRET = 'sk-live-0123456789abcdef';

let home = '';
let project = '';
let ref: SessionRef;
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-mcp-secret-errors-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-mcp-secret-project-'));
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('HARNAS_HOME', home);
  const workId = (await createWork(project, { title: 'Secret errors' })).work.id;
  await updateMap(project, workId, (map) => {
    addSession(map, { provider: 'claude', label: 'one', task: 'first' });
  });
  ref = { projectPath: project, workId, sessionId: 's-01' };
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

function record(transport: McpServerRecord['transport']): McpServerRecord {
  return {
    ...recordDefaults(transport), id: 'leaky', title: 'Leaky', auth: 'none', transport,
    fingerprint: fingerprint(transport), policy: 'allow',
  };
}

function leakyStdio(mode: 'early' | 'late', env: Record<string, string> = {}): McpServerRecord {
  return record({ kind: 'stdio', command: process.execPath, args: [LEAKY_STDIO, 'LEAK_SECRET', mode], env: { LEAK_SECRET: SECRET, ...env } });
}

const call = { op: 'call' as const, server: 'leaky', tool: 'leak', arguments: {}, maxBytes: 65_536 };

/** Текст, который увидит агент: сообщение ошибки со всеми вложенными причинами и полями. */
async function failureOf(run: Promise<unknown>): Promise<string> {
  const error = await run.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  const chain: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    chain.push(current.message, JSON.stringify(current));
  }
  return chain.join('\n');
}

function broker() {
  const created = createSessionMcpBroker(createLog(path.join(home, 'broker.log')));
  closers.push(() => created.closeSession(ref));
  return created.forSession(ref);
}

describe('секреты записи не попадают в текст ошибок', () => {
  it('stdio выходит до initialize и печатает секрет в stderr: ошибка mcp_call без значения', async () => {
    await updateRegistry(() => [leakyStdio('early')]);
    const text = await failureOf(broker()(call));
    // Хвост stderr остаётся для диагностики — вычищено только значение.
    expect(text).toContain('startup failed');
    expect(text).not.toContain(SECRET);
  });

  it('stdio падает на вызове инструмента и печатает секрет: ошибка падения без значения', async () => {
    await updateRegistry(() => [leakyStdio('late')]);
    const text = await failureOf(broker()(call));
    expect(text).toContain('exited');
    expect(text).toContain('crashed');
    expect(text).not.toContain(SECRET);
  });

  it('HTTP отвечает 500 и повторяет заголовок-секрет в теле: ошибка подключения без значения', async () => {
    const fixture = await startLeakyHttpFixture();
    closers.push(() => fixture.close());
    await updateRegistry(() => [record({ kind: 'http', url: fixture.url, headers: { 'x-api-key': SECRET } })]);
    const text = await failureOf(broker()({ ...call, tool: 'ping' }));
    expect(text).toContain('upstream failure');
    expect(text).not.toContain(SECRET);
  });

  it('короткое значение env (DEBUG=1) не портит текст ошибки, длинный секрет по-прежнему вычищен', async () => {
    await updateRegistry(() => [leakyStdio('early', { DEBUG: '1' })]);
    const text = await failureOf(broker()(call));
    expect(text).toContain('line 1');
    expect(text).toContain('startup failed');
    expect(text).not.toContain(SECRET);
  });
});

describe('scrubErrorText', () => {
  it('секрет — подстрока другого секрета: от длинного не остаётся видимых кусков', () => {
    const long = 'token-abcdef-0123456789';
    const short = 'abcdef-0123';
    // Короткий идёт первым в списке: без сортировки от длинного остался бы `token-[redacted]456789`.
    const text = scrubErrorText(`bad ${long} and ${short}`, [short, long]);
    expect(text).toBe('bad [redacted] and [redacted]');
  });

  it('значения короче шести символов не вычищаются', () => {
    expect(scrubErrorText('line 1 -y ok', ['1', '-y', 'ok'])).toBe('line 1 -y ok');
  });
});
