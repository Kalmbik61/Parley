/**
 * «Скопировать в Parley» (план 2026-12-04, §4.6, §4.7, задача T4.1): одна запись конфига провайдера
 * становится записью реестра со значениями в секретах, а проверка подключения решает, сохранится ли
 * она. Фикстуры-серверы — `test/fixtures/mcp/`, конфиги пишутся во временную папку, `PARLEY_HOME` и
 * домашний каталог подменяются: настоящий `~` человека тест не читает и не пишет.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprint, writeRecordSecret, listMcpSecretIds, readMcpSecret, readRegistry, registryPath, updateRegistry } from '@parley/core';
import { recordDefaults } from '@parley/core';
import type { McpServerRecord } from '@parley/core';
import { HostError } from '../errors.js';
import { createMcpHandlers } from '../methods/mcp.js';
import { McpImportError, importServer, slugFromName, uniqueId } from './import.js';
import { startHttpFixture } from '../../test/fixtures/mcp/http-server.mjs';
import { startOAuthFixture } from '../../test/fixtures/mcp/oauth-server.mjs';

const STDIO_FIXTURE = fileURLToPath(new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url));
const SECRET = 'SECRET-XYZ';

let root = '';
let home = '';
let previousParleyHome: string | undefined;
let previousHarnasHome: string | undefined;
/** Окружение хоста для теста: PATH и одна переменная со значением; остального у переноса нет. */
let hostEnv: NodeJS.ProcessEnv;

/** Запись реестра, как её оставил перенос: значения env — ссылки, секреты — в общем storage. */
async function registryFile(): Promise<string> {
  return readFile(registryPath(), 'utf8');
}

async function writeCodexConfig(body: string): Promise<string> {
  const file = path.join(home, '.codex', 'config.toml');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, 'utf8');
  return file;
}

beforeEach(async () => {
  previousParleyHome = process.env['PARLEY_HOME'];
  previousHarnasHome = process.env['HARNAS_HOME'];
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-mcp-import-')));
  home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  process.env['PARLEY_HOME'] = root;
  process.env['HARNAS_HOME'] = root;
  hostEnv = { PATH: process.env['PATH'] ?? '', PRESENT_VAR: SECRET };
});

afterEach(async () => {
  if (previousParleyHome === undefined) delete process.env['PARLEY_HOME'];
  else process.env['PARLEY_HOME'] = previousParleyHome;
  if (previousHarnasHome === undefined) delete process.env['HARNAS_HOME'];
  else process.env['HARNAS_HOME'] = previousHarnasHome;
  await rm(root, { recursive: true, force: true });
});

const codexSource = (file: string, name: string) => ({ provider: 'codex', file, name });

describe('mcp.import: копирование записи провайдера в реестр (§4.6)', () => {
  it('копирует stdio-запись Codex: значения в секретах, подсказки и origin на месте', async () => {
    const file = await writeCodexConfig(
      [
        '[mcp_servers."Filesystem MCP"]',
        'command = "node"',
        `args = ["${STDIO_FIXTURE}"]`,
        `env = { API_TOKEN = "${SECRET}", LOG_LEVEL = "debug" }`,
        'env_vars = ["PRESENT_VAR"]',
        'enabled_tools = ["probe"]',
        'tool_timeout_sec = 90',
        '',
      ].join('\n'),
    );

    const result = await importServer({
      source: codexSource(file, 'Filesystem MCP'),
      userHome: home,
      env: hostEnv,
    });

    expect(result).toEqual({ id: 'filesystem-mcp', status: 'ok', tools: 1, resources: 0, prompts: 0 });
    const [record] = await readRegistry();
    expect(record).toBeDefined();
    expect(record).toMatchObject({
      id: 'filesystem-mcp',
      title: 'Filesystem MCP',
      auth: 'none',
      // §4.1: stdio — процесс на сессию; §4.6: включённые инструменты уходят в белый список.
      scope: 'session',
      enabled: true,
      projects: [],
      sampling: 'ask',
      policy: { allow: ['probe'] },
      timeoutSec: 90,
      origin: { provider: 'codex', file, name: 'Filesystem MCP' },
    });
    if (record === undefined) return;
    expect(record.transport.kind).toBe('stdio');
    if (record.transport.kind !== 'stdio') return;
    // §4.1: команда хранится абсолютным путём, найденным в PATH хоста.
    expect(path.isAbsolute(record.transport.command)).toBe(true);
    expect(path.basename(record.transport.command)).toBe('node');
    expect(record.transport.env).toEqual({
      API_TOKEN: { secret: 'mcp:filesystem-mcp:API_TOKEN' },
      LOG_LEVEL: { secret: 'mcp:filesystem-mcp:LOG_LEVEL' },
      // `env_vars = ["PRESENT_VAR"]` — та же переменная под своим именем, значение из окружения хоста.
      PRESENT_VAR: { secret: 'mcp:filesystem-mcp:PRESENT_VAR' },
    });
    expect(record.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    // Значение живёт в секрете и раскрывается при подключении.
    expect(await readMcpSecret('mcp:filesystem-mcp:API_TOKEN')).toBe(SECRET);
    expect(await readMcpSecret('mcp:filesystem-mcp:PRESENT_VAR')).toBe(SECRET);
  });

  it('значений секретов нет ни в registry.json, ни в ответе метода', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.secretual]', 'command = "node"', `args = ["${STDIO_FIXTURE}"]`, `env = { TOKEN = "${SECRET}" }`, ''].join('\n'),
    );

    const result = await importServer({ source: codexSource(file, 'secretual'), userHome: home, env: hostEnv });

    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(await registryFile()).not.toContain(SECRET);
    // Ключ остаётся: по нему форма и показывает имя переменной.
    expect(await registryFile()).toContain('TOKEN');
  });

  it('копирует HTTP-сервер из конфига Claude: заголовки в секретах, scope общий', async () => {
    const fixture = await startHttpFixture();
    try {
      const file = path.join(home, '.mcp.json');
      await writeFile(
        file,
        JSON.stringify({ mcpServers: { ocean: { type: 'http', url: fixture.url, headers: { 'X-Api-Key': SECRET } } } }),
        'utf8',
      );

      const result = await importServer({
        source: { provider: 'claude', file, name: 'ocean' },
        userHome: home,
        env: hostEnv,
      });

      // Фикстура объявила tools и resources: проверка видит оба каталога (§4.7).
      expect(result).toEqual({ id: 'ocean', status: 'ok', tools: 1, resources: 1, prompts: 0 });
      const [record] = await readRegistry();
      expect(record).toMatchObject({ scope: 'shared', auth: 'headers' });
      if (record === undefined || record.transport.kind === 'stdio') return;
      expect(record.transport.headers).toEqual({ 'X-Api-Key': { secret: 'mcp:ocean:X-Api-Key' } });
      expect(record.transport.url).toBe(fixture.url);
      // Раскрытый секрет ушёл серверу в заголовке — значит ссылка работает.
      expect(fixture.seen.headers?.['x-api-key']).toBe(SECRET);
    } finally {
      await fixture.close();
    }
  });

  it('тайм-аут конфига не больше потолка реестра (§4.1)', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.slow]', 'command = "node"', `args = ["${STDIO_FIXTURE}"]`, 'tool_timeout_sec = 99999', ''].join('\n'),
    );

    await importServer({ source: codexSource(file, 'slow'), userHome: home, env: hostEnv });

    const [record] = await readRegistry();
    expect(record?.timeoutSec).toBe(1800);
  });

  it('сервер parley и чужие провайдеры не переносятся', async () => {
    const file = await writeCodexConfig(['[mcp_servers.parley]', 'command = "node"', ''].join('\n'));

    const notParley = await importServer({ source: codexSource(file, 'parley'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);
    expect(notParley).toBeInstanceOf(McpImportError);
    expect((notParley as McpImportError).code).toBe('not_found');

    const unknownProvider = await importServer({
      source: { provider: 'nope', file, name: 'parley' },
      userHome: home,
      env: hostEnv,
    }).catch((cause: unknown) => cause);
    expect((unknownProvider as McpImportError).code).toBe('bad_request');
    expect(await readRegistry()).toEqual([]);
  });
});

describe('mcp.import: отказы по §4.6 и §4.7', () => {
  it('${VAR} без значения — отказ с именем переменной, реестр не изменён', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.tenant]', 'command = "node"', `args = ["${STDIO_FIXTURE}"]`, 'env = { TENANT = "${ABSENT_VAR}" }', ''].join('\n'),
    );

    const error = await importServer({ source: codexSource(file, 'tenant'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(McpImportError);
    expect((error as McpImportError).code).toBe('bad_request');
    expect((error as Error).message).toContain('ABSENT_VAR');
    expect((error as Error).message).not.toContain(SECRET);
    expect(await readRegistry()).toEqual([]);
    expect(await listMcpSecretIds()).toEqual([]);
  });

  it('bearer_token_env_var без значения — тот же отказ по имени переменной', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.remote]', 'url = "https://mcp.example.test/mcp"', 'bearer_token_env_var = "ABSENT_TOKEN"', ''].join('\n'),
    );

    const error = await importServer({ source: codexSource(file, 'remote'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect((error as McpImportError).code).toBe('bad_request');
    expect((error as Error).message).toContain('ABSENT_TOKEN');
  });

  it('команды нет в PATH — отказ с её именем', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.gone]', 'command = "parley-no-such-mcp-command"', 'args = []', ''].join('\n'),
    );

    const error = await importServer({ source: codexSource(file, 'gone'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect((error as McpImportError).code).toBe('bad_request');
    expect((error as Error).message).toContain('parley-no-such-mcp-command');
    expect(await listMcpSecretIds()).toEqual([]);
  });

  it('проверка не прошла: запись не сохраняется, её секреты удалены', async () => {
    const file = await writeCodexConfig(
      [
        '[mcp_servers.broken]',
        'command = "node"',
        'args = ["/nonexistent/parley-mcp-fixture.mjs"]',
        `env = { TOKEN = "${SECRET}" }`,
        '',
      ].join('\n'),
    );

    const error = await importServer({ source: codexSource(file, 'broken'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(McpImportError);
    expect((error as McpImportError).code).toBe('bad_request');
    // §4.7: «не запускается: <stderr>» — сообщение и хвост stderr доходят до окна.
    expect((error as Error).message).toContain('failed to connect');
    expect((error as McpImportError).data?.stderrTail).toBeTruthy();
    expect(await readRegistry()).toEqual([]);
    // Секрет писался под id этой записи и убран вместе с ней.
    expect(await listMcpSecretIds()).toEqual([]);
    expect(await readMcpSecret('mcp:broken:TOKEN')).toBeNull();
  });

  it('проверка не прошла: значение секрета из stderr не попадает ни в сообщение, ни в data ошибки', async () => {
    const leaky = fileURLToPath(new URL('../../test/fixtures/mcp/leaky-stdio-server.mjs', import.meta.url));
    const file = await writeCodexConfig(
      [
        '[mcp_servers.leaky]',
        'command = "node"',
        `args = ["${leaky}", "LEAK_SECRET", "early"]`,
        `env = { LEAK_SECRET = "${SECRET}" }`,
        '',
      ].join('\n'),
    );

    const error = await importServer({ source: codexSource(file, 'leaky'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(McpImportError);
    const failure = error as McpImportError;
    // Хвост stderr по-прежнему доходит до окна — без значения.
    expect(failure.data?.stderrTail).toContain('startup failed');
    expect(failure.message).toContain('startup failed');
    expect(JSON.stringify({ message: failure.message, data: failure.data })).not.toContain(SECRET);
  });

  it('значение длиннее потолка секретов — отказ по имени ключа, секретов не остаётся', async () => {
    const file = await writeCodexConfig(
      [
        '[mcp_servers.huge]',
        'command = "node"',
        `args = ["${STDIO_FIXTURE}"]`,
        `env = { BLOB = "${'k'.repeat(64 * 1024 + 1)}" }`,
        '',
      ].join('\n'),
    );

    const error = await importServer({ source: codexSource(file, 'huge'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect((error as McpImportError).code).toBe('bad_request');
    expect((error as Error).message).toContain('BLOB');
    expect(await listMcpSecretIds()).toEqual([]);
    expect(await readRegistry()).toEqual([]);
  });

  it('записи нет в файле — not_found', async () => {
    const file = await writeCodexConfig(['[mcp_servers.other]', 'command = "node"', ''].join('\n'));

    const error = await importServer({ source: codexSource(file, 'absent'), userHome: home, env: hostEnv }).catch((cause: unknown) => cause);

    expect((error as McpImportError).code).toBe('not_found');
  });

  it('OAuth-сервер: токены не переносятся, запись сохраняется со статусом auth-required (§4.5)', async () => {
    const fixture = await startOAuthFixture();
    try {
      const file = path.join(home, '.qwen', 'settings.json');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        JSON.stringify({ mcpServers: { graph: { httpUrl: fixture.url, oauth: { enabled: true } } } }),
        'utf8',
      );

      const result = await importServer({
        source: { provider: 'qwen', file, name: 'graph' },
        userHome: home,
        env: hostEnv,
      });

      expect(result).toEqual({ id: 'graph', status: 'auth-required' });
      const [record] = await readRegistry();
      expect(record).toMatchObject({ auth: 'oauth', scope: 'shared' });
      // Никаких токенов провайдера в записи: человек входит заново в Настройках → MCP.
      expect(JSON.stringify(record)).not.toContain('fixture-access-token');
      expect(await registryFile()).not.toContain(SECRET);
    } finally {
      await fixture.close();
    }
  });
});

describe('mcp.import: existing HTTP connections', () => {
  it.each(['same', 'header', 'query'] as const)('compares resolved headers and query before probing: %s', async (change) => {
    const url = 'https://server.example.invalid/mcp?key=synthetic-query';
    const transport = { kind: 'http' as const, url, headers: { Authorization: await writeRecordSecret('demo', 'Authorization', SECRET) } };
    await updateRegistry(() => [{ id: 'demo', title: 'Demo', transport, auth: 'headers', ...recordDefaults(transport), fingerprint: fingerprint(transport) }]);
    const before = await registryFile();
    const file = path.join(home, 'mcp.json');
    await writeFile(file, JSON.stringify({ mcpServers: { demo: {
      type: 'http', url: change === 'query' ? url + '-changed' : url,
      headers: { Authorization: change === 'header' ? 'different-synthetic-token' : SECRET },
    } } }));
    let checks = 0;
    const result = importServer({ source: { provider: 'kimi', file, name: 'demo' }, userHome: home, env: hostEnv, beforeSave: () => { checks++; } });
    if (change === 'same') {
      await expect(result).resolves.toEqual({ id: 'demo', status: 'existing' });
      expect(checks).toBe(1);
    } else {
      await expect(result).rejects.toMatchObject({ code: 'conflict', data: { reason: 'different-values' } });
      expect(checks).toBe(0);
    }
    expect(await registryFile()).toBe(before);
    expect(await listMcpSecretIds()).toEqual(['mcp:demo:Authorization']);
  });
});

describe('mcp.import: id записи (§4.1)', () => {
  it('конфликт id — суффикс -2, повтор использует запись', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.dup]', 'command = "node"', `args = ["${STDIO_FIXTURE}"]`, `env = { TOKEN = "${SECRET}" }`, ''].join('\n'),
    );
    // Первая запись уже занята: перенос берёт следующий свободный slug.
    const taken: McpServerRecord = {
      id: 'dup',
      title: 'Занято',
      transport: { kind: 'stdio', command: '/bin/true', args: [], env: {} },
      auth: 'none',
      ...recordDefaults({ kind: 'stdio', command: '/bin/true', args: [], env: {} }),
      fingerprint: 'a'.repeat(64),
    };
    await updateRegistry(() => [taken]);

    expect(await importServer({ source: codexSource(file, 'dup'), userHome: home, env: hostEnv })).toMatchObject({
      id: 'dup-2',
      status: 'ok',
    });
    expect(await importServer({ source: codexSource(file, 'dup'), userHome: home, env: hostEnv })).toMatchObject({
      id: 'dup-2',
      status: 'existing',
    });
    expect((await readRegistry()).map((record) => record.id)).toEqual(['dup', 'dup-2']);
    // Секреты каждой копии лежат под своим id; чужая запись не тронута.
    expect((await listMcpSecretIds()).sort()).toEqual([
      'mcp:dup-2:TOKEN',
    ]);
  });

  it('переданный id и заголовок попадают в запись', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.x]', 'command = "node"', `args = ["${STDIO_FIXTURE}"]`, ''].join('\n'),
    );

    const result = await importServer({
      source: codexSource(file, 'x'),
      id: 'given-id',
      title: 'Мой сервер',
      userHome: home,
      env: hostEnv,
    });

    expect(result.id).toBe('given-id');
    const [record] = await readRegistry();
    expect(record).toMatchObject({ id: 'given-id', title: 'Мой сервер' });
  });

  it('slug из имени и суффиксы уникальности', () => {
    expect(slugFromName('Filesystem MCP')).toBe('filesystem-mcp');
    expect(slugFromName('  ..  ')).toBe('mcp-server');
    expect(slugFromName(`${'x'.repeat(60)}`)).toHaveLength(40);
    expect(uniqueId('a', new Set())).toBe('a');
    expect(uniqueId('a', new Set(['a']))).toBe('a-2');
    expect(uniqueId('a', new Set(['a', 'a-2']))).toBe('a-3');
    // Основа урезается так, чтобы с суффиксом id остался в пределах 40 символов.
    const long = 'x'.repeat(40);
    expect(uniqueId(long, new Set([long]))).toBe(`${'x'.repeat(38)}-2`);
  });
});

describe('mcp.import и mcp.probe как методы хоста', () => {
  const request = {} as never;

  it('mcp.probe отвечает итогом проверки по черновику из окна', async () => {
    const handlers = createMcpHandlers({ userHome: () => home, env: hostEnv });

    const result = await handlers.mcpProbe(
      { record: { id: 'draft', title: 'Черновик', transport: { kind: 'stdio', command: process.execPath, args: [STDIO_FIXTURE], env: {} } } },
      request,
    );

    expect(result).toEqual({ status: 'ok', tools: 1, resources: 0, prompts: 0 });
  });

  it('mcp.import превращает отказ переноса в HostError с кодом и без значений', async () => {
    const file = await writeCodexConfig(
      ['[mcp_servers.tenant]', 'command = "node"', `args = ["${STDIO_FIXTURE}"]`, 'env_vars = ["ABSENT_VAR"]', ''].join('\n'),
    );
    const handlers = createMcpHandlers({ userHome: () => home, env: hostEnv });

    const error = await handlers
      .mcpImport({ source: { provider: 'codex', file, name: 'tenant' } }, request)
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(HostError);
    expect((error as HostError).code).toBe('bad_request');
    expect((error as HostError).message).toContain('ABSENT_VAR');
    expect((error as HostError).message).not.toContain(SECRET);
  });

  it('неизвестный провайдер — bad_request, переменная окружения не раскрывается из процесса теста', async () => {
    const handlers = createMcpHandlers({ userHome: () => home, env: hostEnv });
    const error = await handlers
      .mcpImport({ source: { provider: 'constructor', file: path.join(home, 'x.json'), name: 'x' } }, request)
      .catch((cause: unknown) => cause);
    expect((error as HostError).code).toBe('bad_request');
  });
});
