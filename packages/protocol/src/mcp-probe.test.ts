import { describe, expect, it } from 'vitest';
import { METHODS } from './methods.js';
import { mcpImportRequest, mcpProbeRequest, mcpRecordDraftSchema, mcpTransportSchema } from './mcp-probe.js';

// Схемы `mcp.probe` и `mcp.import` (план 2026-12-04, §4.6, §4.7, задача T4.1): черновик записи
// проходит в том же виде, что отдаёт читатель реестра, а значения и чужие поля — нет.

describe('mcp.probe: параметры', () => {
  it('методы добавлены в реестр METHODS', () => {
    expect(Object.keys(METHODS)).toContain('mcp.probe');
    expect(Object.keys(METHODS)).toContain('mcp.import');
  });

  it('принимает черновик с transport и опциональными полями', () => {
    const parsed = mcpProbeRequest.safeParse({
      record: {
        id: 'draft-server',
        title: 'Черновик',
        transport: { kind: 'stdio', command: 'npx', args: ['-y', 'x'], env: { TOKEN: { secret: 'mcp:draft:TOKEN' } } },
      },
    });
    expect(parsed.success).toBe(true);
  });

  it('политика-список принимает others, но не другие значения', () => {
    const base = { id: 'x', title: 'T', transport: { kind: 'stdio', command: 'node', args: [], env: {} } };
    const policy = (value: unknown) => mcpRecordDraftSchema.safeParse({ ...base, policy: value }).success;
    expect(policy({ allow: ['a'] })).toBe(true);
    expect(policy({ allow: ['a'], others: 'ask' })).toBe(true);
    expect(policy({ allow: ['a'], others: 'deny' })).toBe(true);
    expect(policy({ allow: ['a'], others: 'x' })).toBe(false);
  });

  it('отвергает чужие поля записи и транспорта, длинный id и секрет без id', () => {
    const base = { id: 'x', title: 'T', transport: { kind: 'stdio', command: 'node', args: [], env: {} } };
    expect(mcpProbeRequest.safeParse({ record: { ...base, extra: 1 } }).success).toBe(false);
    expect(mcpProbeRequest.safeParse({
      record: { ...base, transport: { ...base.transport, headers: {} } },
    }).success).toBe(false);
    expect(mcpProbeRequest.safeParse({ record: { ...base, id: 'BAD ID' } }).success).toBe(false);
    expect(mcpProbeRequest.safeParse({ record: { ...base, id: 'x'.repeat(41) } }).success).toBe(false);
    expect(mcpProbeRequest.safeParse({
      record: { ...base, transport: { kind: 'stdio', command: 'node', args: [], env: { K: { secret: '' } } } },
    }).success).toBe(false);
  });

  it('timeoutSec — в пределах потолка реестра, fingerprint — sha256', () => {
    const record = (timeoutSec: number, fingerprint = 'a'.repeat(64)) => ({
      id: 'x',
      title: 'T',
      transport: { kind: 'http', url: 'https://mcp.example.test/mcp', headers: {} },
      timeoutSec,
      fingerprint,
    });
    expect(mcpProbeRequest.safeParse({ record: record(1800) }).success).toBe(true);
    expect(mcpProbeRequest.safeParse({ record: record(1801) }).success).toBe(false);
    expect(mcpProbeRequest.safeParse({ record: record(600, 'zz') }).success).toBe(false);
  });

  it('значение с NUL и многострочный url не проходят', () => {
    expect(mcpTransportSchema.safeParse({
      kind: 'stdio', command: 'node\u0000', args: [], env: {},
    }).success).toBe(false);
    expect(mcpTransportSchema.safeParse({
      kind: 'http', url: 'https://a.test/mcp\nX: 1', headers: {},
    }).success).toBe(false);
  });
});

describe('mcp.import: параметры', () => {
  it('принимает источник и необязательные id и title', () => {
    expect(mcpImportRequest.safeParse({
      source: { provider: 'codex', file: '/home/u/.codex/config.toml', name: 'files' },
    }).success).toBe(true);
    expect(mcpImportRequest.safeParse({
      source: { provider: 'custom:glm', file: '/home/u/.parley/providers/custom-glm/.claude.json', name: 'files' },
      id: 'files-2',
      title: 'Файлы',
    }).success).toBe(true);
  });

  it('требует source целиком и slug в id', () => {
    expect(mcpImportRequest.safeParse({ source: { provider: 'codex', file: '/x' } }).success).toBe(false);
    expect(mcpImportRequest.safeParse({
      source: { provider: 'codex', file: '/x', name: 'n' },
      id: 'Files',
    }).success).toBe(false);
  });

  it('черновик записи принимает только известные поля модели реестра', () => {
    expect(mcpRecordDraftSchema.safeParse({ id: 'x', title: 'T', transport: { kind: 'sse', url: 'https://a.test/s', headers: {} }, auth: 'oauth' }).success).toBe(true);
    expect(mcpRecordDraftSchema.safeParse({ id: 'x', title: 'T', transport: { kind: 'sse', url: 'https://a.test/s', headers: {} }, auth: 'basic' }).success).toBe(false);
  });
});

describe('mcp.move и mcp.return: параметры', () => {
  const source = { provider: 'opencode', file: '/example/opencode.jsonc', name: 'demo' };

  it('перенос принимает параметры копирования', () => {
    expect(METHODS['mcp.move'].parse({ source, id: 'demo', title: 'Сервер' })).toEqual({
      source, id: 'demo', title: 'Сервер',
    });
  });

  it('возврат принимает id резервной копии, но не путь к ней', () => {
    const backupId = '1796380000000-12345678-1234-1234-1234-123456789abc';
    expect(METHODS['mcp.return'].parse({ source, backupId })).toEqual({ source, backupId });
    expect(METHODS['mcp.return'].safeParse({ source, backupId: '../backup' }).success).toBe(false);
    expect(METHODS['mcp.return'].safeParse({ source, backupId, backupFile: '/example/backup' }).success).toBe(false);
  });
});
