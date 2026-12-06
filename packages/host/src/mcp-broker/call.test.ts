import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ContentBlock, TextContent } from '@modelcontextprotocol/sdk/types.js';
import type { McpServerRecord } from '@parley/core';
import { recordDefaults } from '@parley/core';
import { McpPool, McpPoolError } from './pool.js';
import type { McpPoolContext, McpPoolStatus } from './pool.js';
import {
  callTool,
  getPrompt,
  McpCallError,
  readResource,
  safeArtifactName,
  TEXT_HEAD_LIMIT_BYTES,
  TEXT_TOTAL_LIMIT_BYTES,
} from './call.js';

/**
 * T2.3: вызовы поверх пула (§4.3, §4.4) — тайм-аут `timeoutSec` с `notifications/cancelled`,
 * отмена внешним сигналом, ограничение ответа с выгрузкой в каталог артефактов и ошибка пула
 * при падении сервера.
 *
 * Фикстура — `test/fixtures/mcp/call-server.mjs`: `big_text` отдаёт N байт текста, `blob` —
 * блок image/audio, `slow` отвечает через `ms` и пишет маркер по пришедшей отмене, `boom`
 * роняет процесс. Часы настоящие: дочерние процессы и каналы живут на реальном времени.
 */

const CALL_FIXTURE = fileURLToPath(
  new URL('../../test/fixtures/mcp/call-server.mjs', import.meta.url),
);

/** Сколько ждать файла-маркера отмены от дочернего процесса. */
const MARKER_WAIT_MS = 10000;

function callRecord(id: string): McpServerRecord {
  const transport = {
    kind: 'stdio' as const,
    command: process.execPath,
    args: [CALL_FIXTURE],
    env: {},
  };
  return {
    id,
    title: `Фикстура вызовов ${id}`,
    transport,
    auth: 'none',
    ...recordDefaults(transport),
    fingerprint: `fp-${id}`,
  };
}

function textsOf(content: ContentBlock[]): string[] {
  return content
    .filter((block): block is TextContent => block.type === 'text')
    .map((block) => block.text);
}

/** Декодированный размер image/audio-блока; -1, если блок не медиа. */
function decodedSize(block: ContentBlock | undefined): number {
  if (block === undefined) {
    return -1;
  }
  if (block.type === 'image' || block.type === 'audio') {
    return Buffer.from(block.data, 'base64').length;
  }
  return -1;
}

async function waitForMarker(path: string): Promise<{ requestId: number; reason: string }> {
  const deadline = Date.now() + MARKER_WAIT_MS;
  while (Date.now() < deadline) {
    // Под нагрузкой полного прогона файл может быть виден раньше, чем дописан: ждём целый JSON.
    if (existsSync(path)) {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as { requestId: number; reason: string };
      } catch {
        // ещё не дописан
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`cancel marker ${path} was not written`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('mcp-broker/call: ограничения ответа (§4.4)', () => {
  let dir: string;
  let artifacts: string;
  let pool: McpPool;
  let ctx: McpPoolContext;
  let record: McpServerRecord;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'parley-call-')));
    artifacts = join(dir, 'artifacts');
    pool = new McpPool({ resolveValues: async () => ({}) });
    ctx = { sessionId: 's-1', projectDir: dir, cwd: dir };
    record = callRecord('call-limits');
  });

  afterEach(async () => {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('текст в 200 КБ: агенту первые 8 КБ, путь и truncated, полное содержимое в файле', async () => {
    const total = 200 * 1024;
    const outcome = await callTool(pool, record, ctx, {
      name: 'big_text',
      args: { bytes: total },
      callId: 'call-big',
      artifactsDir: artifacts,
    });

    expect(outcome.truncated).toBe(true);
    const text = textsOf(outcome.content)[0] ?? '';
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(TEXT_HEAD_LIMIT_BYTES);
    const file = join(artifacts, 'mcp', 'call-big.txt');
    expect(outcome.artifacts).toEqual([file]);
    expect(text).toContain(file);
    expect(text.startsWith('xxx')).toBe(true);

    const full = readFileSync(file, 'utf8');
    expect(Buffer.byteLength(full, 'utf8')).toBe(total);
    expect(full.startsWith(text.slice(0, 1000))).toBe(true);
    // Ответ чужого сервера пишется под 0600.
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('текст меньше лимита проходит без изменений и без файлов', async () => {
    const outcome = await callTool(pool, record, ctx, {
      name: 'big_text',
      args: { bytes: 4096 },
      callId: 'call-small',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(false);
    expect(outcome.artifacts).toEqual([]);
    expect(textsOf(outcome.content)[0]).toHaveLength(4096);
    expect(existsSync(join(artifacts, 'mcp'))).toBe(false);
  });

  it('бюджет текста считается по всем блокам ответа', async () => {
    const total = TEXT_TOTAL_LIMIT_BYTES + 36 * 1024;
    const outcome = await callTool(pool, record, ctx, {
      name: 'big_text',
      args: { bytes: total, parts: 4 },
      callId: 'call-parts',
      artifactsDir: artifacts,
    });
    const blocks = textsOf(outcome.content);
    expect(outcome.content).toHaveLength(4);
    expect(outcome.truncated).toBe(true);
    // Первый непоместившийся блок несёт усечённый текст и путь, остальные очищаются.
    expect(Buffer.byteLength(blocks[0] ?? '', 'utf8')).toBeLessThanOrEqual(TEXT_HEAD_LIMIT_BYTES);
    expect(blocks[0]).toContain('call-parts.txt');
    expect(blocks.slice(1)).toEqual(['', '', '']);
    expect(readFileSync(outcome.artifacts[0] ?? '', 'utf8')).toHaveLength(total + 3);
  });

  it('картинка в 1 МБ проходит без изменений', async () => {
    const outcome = await callTool(pool, record, ctx, {
      name: 'blob',
      args: { bytes: 1024 * 1024, mime: 'image/png' },
      callId: 'call-image-1mb',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(false);
    expect(outcome.artifacts).toEqual([]);
    expect(outcome.content[0]?.type).toBe('image');
    expect(decodedSize(outcome.content[0])).toBe(1024 * 1024);
  });

  it('картинка в 3 МБ сохраняется в файл и заменяется ссылкой', async () => {
    const size = 3 * 1024 * 1024;
    const outcome = await callTool(pool, record, ctx, {
      name: 'blob',
      args: { bytes: size, mime: 'image/png' },
      callId: 'call-image-3mb',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(true);
    const file = join(artifacts, 'mcp', 'call-image-3mb-1.png');
    expect(outcome.artifacts).toEqual([file]);
    expect(outcome.content[0]?.type).toBe('text');
    expect(textsOf(outcome.content)[0]).toContain(file);
    expect(readFileSync(file)).toHaveLength(size);
  });

  it('callId очищается до безопасного имени, файл остаётся в каталоге артефактов', async () => {
    const outcome = await callTool(pool, record, ctx, {
      name: 'big_text',
      args: { bytes: 100 * 1024 },
      callId: '../../evil',
      artifactsDir: artifacts,
    });
    const file = outcome.artifacts[0] ?? '';
    expect(dirname(file)).toBe(join(artifacts, 'mcp'));
    expect(basename(file)).toBe(`${safeArtifactName('../../evil')}.txt`);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(join(dir, 'evil.txt'))).toBe(false);
  });

  it('вложенный ресурс делит бюджет текста и подпадает под лимит media', async () => {
    const outcome = await callTool(pool, record, ctx, {
      name: 'embed',
      args: { chars: 100 * 1024, blobBytes: 3 * 1024 * 1024 },
      callId: 'call-embed',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(true);
    const textFile = join(artifacts, 'mcp', 'call-embed.txt');
    const imageFile = join(artifacts, 'mcp', 'call-embed-1.png');
    expect(outcome.artifacts).toEqual([textFile, imageFile]);

    const embedded = outcome.content[1] as { type: string; resource?: { text?: string } };
    expect(embedded.type).toBe('resource');
    expect(Buffer.byteLength(embedded.resource?.text ?? '', 'utf8')).toBeLessThanOrEqual(
      TEXT_HEAD_LIMIT_BYTES,
    );
    expect(embedded.resource?.text).toContain(textFile);

    // Blob-блок крупнее 2 МБ становится текстовой ссылкой на файл.
    const link = outcome.content[2] as { type: string; text?: string };
    expect(link.type).toBe('text');
    expect(link.text).toContain(imageFile);
    expect(readFileSync(imageFile)).toHaveLength(3 * 1024 * 1024);

    const full = readFileSync(textFile, 'utf8');
    expect(full.startsWith(`шапка\n${'q'.repeat(1000)}`)).toBe(true);
    expect(full).toHaveLength(100 * 1024 + 6);
  }, 20000);
});

describe('mcp-broker/call: тайм-аут и отмена (§4.3, §4.4)', () => {
  let dir: string;
  let artifacts: string;
  let pool: McpPool;
  let ctx: McpPoolContext;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'parley-call-cancel-')));
    artifacts = join(dir, 'artifacts');
    pool = new McpPool({ resolveValues: async () => ({}) });
    ctx = { sessionId: 's-1', projectDir: dir, cwd: dir };
  });

  afterEach(async () => {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('тайм-аут шлёт notifications/cancelled и даёт агенту ошибку с числом секунд', async () => {
    const record = callRecord('call-timeout');
    record.timeoutSec = 1;
    const marker = join(dir, 'cancelled-by-timeout.json');

    const cause = await callTool(pool, record, ctx, {
      name: 'slow',
      args: { ms: 5000, marker },
      callId: 'call-timeout',
      artifactsDir: artifacts,
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(McpCallError);
    const error = cause as McpCallError;
    expect(error.kind).toBe('timeout');
    expect(error.serverId).toBe('call-timeout');
    expect(error.timeoutSec).toBe(1);
    expect(error.message).toContain('timed out after 1 s');

    // Сервер видел отмену: фикстура записала маркер с причиной из сигнала.
    const seen = await waitForMarker(marker);
    expect(seen.requestId).toBeTypeOf('number');
    expect(seen.reason).toContain('timed out after 1 s');
  }, 20000);

  it('внешний signal прерывает живой вызов и тоже шлёт cancelled серверу', async () => {
    const record = callRecord('call-signal');
    const marker = join(dir, 'cancelled-by-signal.json');
    const controller = new AbortController();

    const started = callTool(pool, record, ctx, {
      name: 'slow',
      args: { ms: 5000, marker },
      callId: 'call-signal',
      artifactsDir: artifacts,
      signal: controller.signal,
    });
    // Даём запросу уйти в канал: подключение и tools/call живут на реальном времени.
    await sleep(400);
    controller.abort();

    const cause = await started.then(() => null).catch((error: unknown) => error);
    expect(cause).toBeInstanceOf(McpCallError);
    const error = cause as McpCallError;
    expect(error.kind).toBe('cancelled');
    expect(error.message).toContain('was cancelled');
    expect(error.timeoutSec).toBeUndefined();

    const seen = await waitForMarker(marker);
    expect(seen.reason).toContain('AbortError');
  }, 20000);

  it('уже отменённый signal не поднимает соединение', async () => {
    const record = callRecord('call-early');
    const controller = new AbortController();
    controller.abort();
    const statuses: McpPoolStatus[] = [];
    pool.onStatus((event) => statuses.push(event.status));

    const cause = await callTool(pool, record, ctx, {
      name: 'big_text',
      args: { bytes: 8 },
      callId: 'call-early',
      artifactsDir: artifacts,
      signal: controller.signal,
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(McpCallError);
    expect((cause as McpCallError).kind).toBe('cancelled');
    expect(statuses).toEqual([]);
  });

  it('падение сервера во время вызова отдаёт ошибку пула, а не «Connection closed»', async () => {
    const record = callRecord('call-crash');
    const cause = await callTool(pool, record, ctx, {
      name: 'boom',
      args: { code: 4, tail: 'boom-marker' },
      callId: 'call-crash',
      artifactsDir: artifacts,
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(cause).toBeInstanceOf(McpPoolError);
    const error = cause as McpPoolError;
    expect(error.kind).toBe('crashed');
    expect(error.exitCode).toBe(4);
    expect(error.stderrTail).toContain('boom-marker');
    expect(error.message).toContain('server call-crash exited (code 4)');
    expect(error.message).not.toContain('Connection closed');

    // §4.3: следующий вызов переподключается.
    const retry = await callTool(pool, record, ctx, {
      name: 'big_text',
      args: { bytes: 16 },
      callId: 'call-after-crash',
      artifactsDir: artifacts,
    });
    expect(textsOf(retry.content)[0]).toHaveLength(16);
  }, 20000);
});

describe('mcp-broker/call: ресурсы и промпты (§4.2)', () => {
  let dir: string;
  let artifacts: string;
  let pool: McpPool;
  let ctx: McpPoolContext;
  let record: McpServerRecord;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'parley-call-catalog-')));
    artifacts = join(dir, 'artifacts');
    pool = new McpPool({ resolveValues: async () => ({}) });
    ctx = { sessionId: 's-1', projectDir: dir, cwd: dir };
    record = callRecord('call-catalog');
  });

  afterEach(async () => {
    await pool.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('readResource читает ресурс фикстуры', async () => {
    const outcome = await readResource(pool, record, ctx, {
      uri: 'fixture://note',
      callId: 'res-note',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(false);
    expect(outcome.contents[0]).toMatchObject({
      uri: 'fixture://note',
      mimeType: 'text/plain',
      text: 'короткий ресурс',
    });
  });

  it('большой ресурс уходит в файл, агенту достаются 8 КБ и путь', async () => {
    const outcome = await readResource(pool, record, ctx, {
      uri: 'fixture://big',
      callId: 'res-big',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(true);
    const file = join(artifacts, 'mcp', 'res-big.txt');
    expect(outcome.artifacts).toEqual([file]);
    const entry = outcome.contents[0] as { text?: string };
    expect(Buffer.byteLength(entry.text ?? '', 'utf8')).toBeLessThanOrEqual(TEXT_HEAD_LIMIT_BYTES);
    expect(entry.text).toContain(file);
    expect(readFileSync(file, 'utf8')).toHaveLength(100 * 1024);
  });

  it('blob-ресурс крупнее 2 МБ сохраняется файлом и становится ссылкой', async () => {
    const outcome = await readResource(pool, record, ctx, {
      uri: 'fixture://image',
      callId: 'res-image',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(true);
    const file = join(artifacts, 'mcp', 'res-image-1.png');
    expect(readFileSync(file)).toHaveLength(3 * 1024 * 1024);
    const entry = outcome.contents[0] as { blob?: string; text?: string; uri?: string };
    expect(entry.blob).toBeUndefined();
    expect(entry.uri).toBe('fixture://image');
    expect(entry.text).toContain(file);
  });

  it('getPrompt возвращает сообщения промпта', async () => {
    const outcome = await getPrompt(pool, record, ctx, {
      name: 'note',
      args: { text: 'Привет' },
      callId: 'prompt-note',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(false);
    expect(outcome.description).toBe('Промпт фикстуры');
    expect(outcome.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(outcome.messages[0]?.content).toMatchObject({ type: 'text', text: 'Привет' });
  });

  it('длинный промпт усекается по суммарному бюджету текста', async () => {
    const chars = 200 * 1024;
    const outcome = await getPrompt(pool, record, ctx, {
      name: 'note',
      // Аргументы промпта по протоколу — строки.
      args: { chars: String(chars) },
      callId: 'prompt-big',
      artifactsDir: artifacts,
    });
    expect(outcome.truncated).toBe(true);
    const first = outcome.messages[0]?.content as TextContent;
    const second = outcome.messages[1]?.content as TextContent;
    expect(Buffer.byteLength(first.text, 'utf8')).toBeLessThanOrEqual(TEXT_HEAD_LIMIT_BYTES);
    expect(first.text).toContain(join(artifacts, 'mcp', 'prompt-big.txt'));
    expect(second.text).toBe('');
    const full = readFileSync(outcome.artifacts[0] ?? '', 'utf8');
    expect(full.slice(0, chars)).toBe('z'.repeat(chars));
    expect(full.split('\n')[1]).toBe('Короткий ответ');
  });

  it('неизвестный инструмент отдаёт ошибку сервера как есть', async () => {
    const cause = await callTool(pool, record, ctx, {
      name: 'nope',
      callId: 'call-unknown',
      artifactsDir: artifacts,
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain('nope');
    expect(cause).not.toBeInstanceOf(McpCallError);
  });
});

describe('safeArtifactName (§4.4)', () => {
  it('убирает разделители пути и ведущие точки', () => {
    expect(safeArtifactName('call-42')).toBe('call-42');
    expect(safeArtifactName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeArtifactName('..\\..\\windows\\system32')).toBe('_.._windows_system32');
    expect(safeArtifactName('..')).toBe('call');
    expect(safeArtifactName('')).toBe('call');
    expect(safeArtifactName('a\u0000b/c')).toBe('a_b_c');
    expect(safeArtifactName('x'.repeat(200))).toHaveLength(80);
  });
});
