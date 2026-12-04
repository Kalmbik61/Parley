/**
 * Проверка подключения MCP-сервера (план 2026-12-04, §4.7, задача T4.1): три результата — «работает»
 * с числами объявленных каталогов, «нужен вход» для OAuth без токена и «не запускается» с хвостом
 * stderr. Висящий сервер даёт отказ по тайм-ауту, а не вечное ожидание.
 *
 * `PARLEY_HOME` и `HARNAS_HOME` уводятся во временную папку: `resolveValues` читает секреты оттуда,
 * настоящий дом человека тест не трогает.
 */

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordDefaults, writeRecordSecret } from '@parley/core';
import type { McpServerRecord, McpTransport } from '@parley/core';
import { MCP_PROBE_TIMEOUT_MS, probeRecord, recordFromDraft } from './probe.js';
import { startOAuthFixture } from '../../test/fixtures/mcp/oauth-server.mjs';

const STDIO_FIXTURE = fileURLToPath(new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url));
const HANGING_FIXTURE = fileURLToPath(new URL('../../test/fixtures/mcp/hanging-server.mjs', import.meta.url));

function makeRecord(transport: McpTransport, auth: McpServerRecord['auth'] = 'none'): McpServerRecord {
  return {
    id: `probe-${transport.kind}`,
    title: `Проверка ${transport.kind}`,
    transport,
    auth,
    ...recordDefaults(transport),
    fingerprint: `f`.repeat(64),
  };
}

const stdioRecord = (): McpServerRecord =>
  makeRecord({ kind: 'stdio', command: process.execPath, args: [STDIO_FIXTURE], env: {} });

let home = '';
let previousParleyHome: string | undefined;
let previousHarnasHome: string | undefined;

beforeEach(async () => {
  previousParleyHome = process.env['PARLEY_HOME'];
  previousHarnasHome = process.env['HARNAS_HOME'];
  home = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-mcp-probe-')));
  process.env['PARLEY_HOME'] = home;
  process.env['HARNAS_HOME'] = home;
});

afterEach(async () => {
  if (previousParleyHome === undefined) delete process.env['PARLEY_HOME'];
  else process.env['PARLEY_HOME'] = previousParleyHome;
  if (previousHarnasHome === undefined) delete process.env['HARNAS_HOME'];
  else process.env['HARNAS_HOME'] = previousHarnasHome;
  await rm(home, { recursive: true, force: true });
});

describe('mcp.probe: результаты проверки (§4.7)', () => {
  it('работающий stdio-сервер: ok с числом объявленных каталогов', async () => {
    // Фикстура объявила только tools: ресурсов и промптов нет, и клиент их не запрашивает (§4.7).
    expect(await probeRecord(stdioRecord())).toEqual({
      status: 'ok',
      tools: 1,
      resources: 0,
      prompts: 0,
    });
  });

  it('значение env из секрета раскрывается и в ответ не попадает', async () => {
    const transport: McpTransport = {
      kind: 'stdio',
      command: process.execPath,
      args: [STDIO_FIXTURE],
      env: { PROBE_TOKEN: { secret: 'mcp:probe-stdio:PROBE_TOKEN' } },
    };
    await writeRecordSecret('probe-stdio', 'PROBE_TOKEN', 'SECRET-XYZ');

    const result = await probeRecord(makeRecord(transport));

    expect(result).toEqual({ status: 'ok', tools: 1, resources: 0, prompts: 0 });
    expect(JSON.stringify(result)).not.toContain('SECRET-XYZ');
  });

  it('отсутствующий секрет — отказ, а не пустая переменная', async () => {
    const transport: McpTransport = {
      kind: 'stdio',
      command: process.execPath,
      args: [STDIO_FIXTURE],
      env: { GONE_TOKEN: { secret: 'mcp:probe-stdio:GONE_TOKEN' } },
    };

    const result = await probeRecord(makeRecord(transport));

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.message).toContain('GONE_TOKEN');
    // Имя ключа остаётся, значения в сообщении быть не может.
    expect(result.message).not.toContain('SECRET-XYZ');
  });

  it('OAuth-сервер без токена: auth-required', async () => {
    const fixture = await startOAuthFixture();
    try {
      const record = makeRecord({ kind: 'http', url: fixture.url, headers: {} }, 'oauth');
      expect(await probeRecord(record)).toEqual({ status: 'auth-required' });
    } finally {
      await fixture.close();
    }
  });

  it('незапускаемая команда: failed с хвостом stderr сервера', async () => {
    const record = makeRecord({
      kind: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.stderr.write("PROBE_FAIL\\n", () => process.exit(1));'],
      env: {},
    });

    const result = await probeRecord(record);

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.stderrTail).toContain('PROBE_FAIL');
    expect(result.message).toContain('PROBE_FAIL');
  });

  it('сервер, который не отвечает на tools/list: отказ по тайм-ауту', async () => {
    const record = makeRecord({
      kind: 'stdio',
      command: process.execPath,
      args: [HANGING_FIXTURE],
      env: {},
    });

    const started = Date.now();
    const result = await probeRecord(record, { timeoutMs: 300 });

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.message).toContain('did not answer within 1 s');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('тайм-аут по умолчанию — 30 с (§4.7)', () => {
    expect(MCP_PROBE_TIMEOUT_MS).toBe(30_000);
  });
});

describe('mcp.probe: черновик из окна (§4.7)', () => {
  it('недостающие поля добираются значениями по умолчанию, отпечаток считается на хосте', () => {
    const record = recordFromDraft(
      {
        id: 'draft-server',
        title: 'Черновик',
        transport: { kind: 'stdio', command: 'node', args: ['server.js'], env: {} },
      },
      home,
    );

    expect(record).toMatchObject({
      id: 'draft-server',
      auth: 'none',
      scope: 'session',
      enabled: true,
      projects: [],
      policy: 'ask',
      sampling: 'ask',
      timeoutSec: 600,
    });
    expect(record.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // Черновик HTTP-сервера получает общий scope (§4.1).
    const remote = recordFromDraft(
      {
        id: 'draft-http',
        title: 'Черновик',
        transport: { kind: 'http', url: 'https://mcp.example.test/mcp', headers: {} },
      },
      home,
    );
    expect(remote.scope).toBe('shared');
  });
});
