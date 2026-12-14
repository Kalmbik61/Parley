import { renameSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMcpSecretIds, readRegistry, registryPath } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostError } from '../errors.js';
import { createMcpHandlers } from '../methods/mcp.js';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const fixture = fileURLToPath(new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url));
const secret = 'fake-secret-for-move-tests';
const claudeEntry = JSON.stringify({ command: process.execPath, args: [fixture], env: { TOKEN: secret } });
const openCodeEntry = JSON.stringify({ type: 'local', command: [process.execPath, fixture], environment: { TOKEN: secret } });
const neighbor = '{"command":"other"}';
const request = {} as never;

let home: string;
let handlers: ReturnType<typeof createMcpHandlers>;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-mcp-move-'));
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('HARNAS_HOME', home);
  handlers = createMcpHandlers({ userHome: () => home, env: { HOME: home, PATH: process.env.PATH } });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const tomlHead = '# настройки\r\nmodel  =  "test"\r\n\r\n';
const tomlEntry = [
  '[ mcp_servers . "demo" ]',
  `command  =  ${JSON.stringify(process.execPath)}`,
  `args = [\r\n  ${JSON.stringify(fixture)},\r\n]`,
  '[mcp_servers.demo.env]',
  `TOKEN = "${secret}"`,
  '',
].join('\r\n');
const tomlTail = '# другой сервер\r\n[mcp_servers.neighbor]\r\ncommand = "other"\r\n';

describe('mcp.move и mcp.return: правка конфигов провайдеров', () => {
  it.each([
    { provider: 'claude', fileName: '.claude.json',
      original: `{ "mcpServers": {"demo":${claudeEntry},"neighbor":${neighbor}} }\n`,
      moved: `{ "mcpServers": {"neighbor":${neighbor}} }\n` },
    { provider: 'claude', fileName: '.claude.json',
      original: `{"projects":{"/example":{"mcpServers":{"neighbor":${neighbor},"demo":${claudeEntry}}}}}`,
      moved: `{"projects":{"/example":{"mcpServers":{"neighbor":${neighbor}}}}}` },
    { provider: 'qwen', fileName: 'settings.json',
      original: `{\n  "mcpServers": {"demo":${claudeEntry}}\n}\n`,
      moved: '{\n  "mcpServers": {}\n}\n' },
    { provider: 'kimi', fileName: 'mcp.json',
      original: `{"mcpServers":{"neighbor":${neighbor},"demo":${claudeEntry}}}`,
      moved: `{"mcpServers":{"neighbor":${neighbor}}}` },
    { provider: 'opencode', fileName: 'opencode.jsonc',
      original: `\uFEFF{\n // комментарий корня\n "mcp": {"demo":${openCodeEntry}, /* заметка */ "neighbor": {"type":"local","command":["other"]},},\n}\n`,
      moved: '\uFEFF{\n // комментарий корня\n "mcp": { /* заметка */ "neighbor": {"type":"local","command":["other"]},},\n}\n' },
    { provider: 'codex', fileName: 'config.toml',
      original: tomlHead + tomlEntry + tomlTail,
      moved: tomlHead + tomlTail },
    { provider: 'codex', fileName: 'config.toml',
      original: `mcp_servers = {demo = {command = ${JSON.stringify(process.execPath)}, args = [${JSON.stringify(fixture)}]}, neighbor = {command = "other"}} # заметка\n`,
      moved: 'mcp_servers = { neighbor = {command = "other"}} # заметка\n' },
  ])('$provider: удаляет только запись и побайтно восстанавливает файл', async ({ provider, fileName, original, moved }) => {
    const file = path.join(home, fileName);
    const source = { provider, file, name: 'demo' };
    await writeFile(file, original, { mode: 0o640 });

    const result = await handlers.mcpMove({ source }, request);
    expect(result).toMatchObject({ id: 'demo', status: 'ok' });
    expect(await readRegistry()).toMatchObject([{ id: 'demo', origin: source }]);
    expect(await readFile(file)).toEqual(Buffer.from(moved));
    const backup = `${file}.parley-bak-${result.backupId}`;
    expect(await readFile(backup)).toEqual(Buffer.from(original));
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
    expect((await stat(file)).mode & 0o777).toBe(0o640);

    expect(await handlers.mcpReturn({ source, backupId: result.backupId }, request)).toEqual({ restored: true });
    expect(await readFile(file)).toEqual(Buffer.from(original));
  });

  it.each(['copy', 'move'] as const)('same server from two providers has one record: %s', async (action) => {
    const files = [path.join(home, '.claude.json'), path.join(home, 'mcp.json')];
    const original = JSON.stringify({ mcpServers: { demo: JSON.parse(claudeEntry) } });
    for (const file of files) await writeFile(file, original);
    const results = [];
    for (const [index, provider] of ['claude', 'kimi'].entries()) {
      const params = { source: { provider, file: files[index]!, name: 'demo' } };
      results.push(action === 'copy' ? await handlers.mcpImport(params, request) : await handlers.mcpMove(params, request));
    }
    expect(results).toMatchObject([{ id: 'demo', status: 'ok' }, { id: 'demo', status: 'existing' }]);
    expect(await readRegistry()).toHaveLength(1);
    expect((await handlers.mcpList({}, request)).records[0]?.check).toMatchObject({ status: 'ok', tools: 1 });
    for (const file of files) {
      expect(await readFile(file, 'utf8')).toBe(action === 'copy' ? original : '{"mcpServers":{}}');
    }
    expect((await readdir(home)).filter((file) => file.includes('.parley-bak-'))).toHaveLength(action === 'move' ? 2 : 0);
  });

  it('different values conflict without changing the registry or provider config', async () => {
    const file = path.join(home, 'mcp.json');
    const source = { provider: 'kimi', file, name: 'demo' };
    await writeFile(file, JSON.stringify({ mcpServers: { demo: JSON.parse(claudeEntry) } }));
    await handlers.mcpImport({ source }, request);
    const before = await readFile(registryPath());
    const changed = JSON.stringify({ mcpServers: { demo: { ...JSON.parse(claudeEntry), env: { TOKEN: 'another-synthetic-token' } } } });
    await writeFile(file, changed);
    await expect(handlers.mcpMove({ source }, request)).rejects.toMatchObject({ code: 'conflict', data: { reason: 'different-values' } });
    expect(await readFile(registryPath())).toEqual(before);
    expect(await readFile(file, 'utf8')).toBe(changed);
  });

  it('failed config replacement never removes a pre-existing record or its secrets', async () => {
    const file = path.join(home, 'mcp.json');
    const source = { provider: 'kimi', file, name: 'demo' };
    const original = JSON.stringify({ mcpServers: { demo: JSON.parse(claudeEntry) } });
    await writeFile(file, original);
    await handlers.mcpImport({ source }, request);
    const before = await readFile(registryPath());
    vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error('synthetic replace failure'); });
    await expect(handlers.mcpMove({ source }, request)).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(registryPath())).toEqual(before);
    expect(await listMcpSecretIds()).toEqual(['mcp:demo:TOKEN']);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('не перезаписывает изменения, сделанные после чтения и до записи', async () => {
    const file = path.join(home, '.claude.json');
    const changed = JSON.stringify({ mcpServers: { neighbor: { command: 'new' } }, token: secret });
    const command = `require('node:fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(changed)})`;
    const entry = { command: process.execPath, args: ['-e', `${command}; import(${JSON.stringify(new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url).href)})`], env: { TOKEN: secret } };
    await writeFile(file, JSON.stringify({ mcpServers: { demo: entry } }));

    const error = await handlers.mcpMove({ source: { provider: 'claude', file, name: 'demo' } }, request)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HostError);
    expect(error).toMatchObject({ code: 'conflict' });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(await readFile(file, 'utf8')).toBe(changed);
    expect(await readdir(home)).not.toContainEqual(expect.stringMatching(/parley-bak|\.tmp$/));
    expect(await readRegistry()).toEqual([]);
    expect(await listMcpSecretIds()).toEqual([]);
  });

  it('конкурентный перенос не удаляет секреты победившей копии', async () => {
    const file = path.join(home, 'mcp.json');
    const source = { provider: 'kimi', file, name: 'demo' };
    const marker = path.join(home, 'probe-leader');
    const fixtureUrl = new URL('../../test/fixtures/mcp/stdio-server.mjs', import.meta.url).href;
    // Второй probe ждёт, пока первый завершит перенос; оба успевают начать копирование.
    const run = `
      const fs = require('node:fs');
      const connect = () => import(${JSON.stringify(fixtureUrl)});
      try {
        fs.writeFileSync(${JSON.stringify(marker)}, '', { flag: 'wx' });
        const timer = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(marker + '-ready')})) { clearInterval(timer); void connect(); }
        }, 10);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        fs.writeFileSync(${JSON.stringify(marker + '-ready')}, '');
        const timer = setInterval(() => {
          if (!JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8')).mcpServers.demo) {
            clearInterval(timer);
            void connect();
          }
        }, 10);
      }
    `;
    const entry = { command: process.execPath, args: ['-e', run], env: { TOKEN: secret } };
    await writeFile(file, JSON.stringify({ mcpServers: { demo: entry } }));
    const results = await Promise.allSettled([
      handlers.mcpMove({ source }, request),
      handlers.mcpMove({ source }, request),
    ]);
    const succeeded = results.filter((result) => result.status === 'fulfilled');
    expect(succeeded).toHaveLength(1);
    const id = succeeded[0]!.value.id;
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { code: 'conflict' } },
    ]);
    expect(await readRegistry()).toMatchObject([{ id }]);
    expect(await listMcpSecretIds()).toEqual([`mcp:${id}:TOKEN`]);
  });

  it('не раскрывает stderr проверяемого сервера при отказе переноса', async () => {
    const file = path.join(home, 'settings.json');
    const entry = { command: process.execPath, args: ['-e', 'console.error(process.env.TOKEN); process.exit(1)'], env: { TOKEN: secret } };
    const original = JSON.stringify({ mcpServers: { demo: entry } });
    await writeFile(file, original);

    const error = await handlers.mcpMove({ source: { provider: 'qwen', file, name: 'demo' } }, request)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(HostError);
    expect(error).toMatchObject({ code: 'bad_request' });
    expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('не возвращает запись поверх новых изменений провайдера', async () => {
    const file = path.join(home, 'mcp.json');
    const source = { provider: 'kimi', file, name: 'demo' };
    await writeFile(file, `{"mcpServers":{"demo":${claudeEntry}}}`);
    const { backupId } = await handlers.mcpMove({ source }, request);
    const changed = `{"mcpServers":{"demo":${neighbor}}}`;
    await writeFile(file, changed);
    await expect(handlers.mcpReturn({ source, backupId }, request)).rejects.toMatchObject({ code: 'conflict' });
    expect(await readFile(file, 'utf8')).toBe(changed);
  });
});
