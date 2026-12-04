/**
 * `readEntryValues(file, name, options)` каждого читателя (план 2026-12-04, §4.6, задача T4.1):
 * тот же разбор, что у поиска, но с настоящими значениями `env` и `headers`, и имена переменных
 * окружения хоста — шаблоном `${VAR}`. Фикстуры — выдуманные конфиги из
 * `test/fixtures/mcp-discovery/`: читатель наружу по-прежнему отдаёт пустые карты, а перенос видит
 * значения.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readEntryValues as readClaudeEntry } from './claude.js';
import { readEntryValues as readCodexEntry } from './codex.js';
import { readEntryValues as readGrokEntry } from './grok.js';
import { readEntryValues as readKimiEntry } from './kimi.js';
import { readEntryValues as readOpenCodeEntry } from './opencode.js';
import { readEntryValues as readQwenEntry } from './qwen.js';
import { discoverCodex } from './codex.js';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/mcp-discovery/', import.meta.url));
const HOME = path.join(FIXTURES, 'home-placeholder');
const codexFile = path.join(FIXTURES, 'codex/home/.codex/config.toml');
const claudeFile = path.join(FIXTURES, 'claude/claude.json');
const mcpJsonFile = path.join(FIXTURES, 'claude/mcp.json');
const qwenFile = path.join(FIXTURES, 'qwen/user-settings.json');
const openCodeFile = path.join(FIXTURES, 'opencode/home/.config/opencode/opencode.jsonc');
const kimiFile = path.join(FIXTURES, 'kimi/mcp.json');
const grokFile = path.join(FIXTURES, 'grok/user/.grok/config.toml');

const options = (file: string, name: string) => ({ file, name, userHome: HOME });

describe('readEntryValues: значения вместо имён ключей (§4.6)', () => {
  it('Claude: stdio и HTTP с настоящими env и headers, тот же транспорт, что у читателя', async () => {
    const fs = await readClaudeEntry(options(claudeFile, 'fs'));
    expect(fs).toEqual({
      transport: {
        kind: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-fs'],
        env: { API_KEY: 'SECRET_FS', HOME_DIR: '/srv/fs' },
      },
      auth: 'none',
      hints: {},
    });

    const remote = await readClaudeEntry(options(claudeFile, 'remote'));
    expect(remote?.transport).toMatchObject({
      kind: 'http',
      url: 'https://mcp.example.com/api',
      headers: { Authorization: 'Bearer SECRET_HTTP', 'X-Trace': 'on' },
    });
    expect(remote?.auth).toBe('headers');

    // Тот же `.mcp.json` другого формата чтения — та же дорога.
    expect(await readClaudeEntry(options(mcpJsonFile, 'gh'))).toMatchObject({
      transport: { kind: 'stdio', command: 'docker', env: { GITHUB_TOKEN: 'SECRET_GH' } },
    });
  });

  it('Claude: проектная область того же файла, битые и свои записи — null', async () => {
    expect(await readClaudeEntry(options(claudeFile, 'proj'))).toMatchObject({
      transport: { kind: 'http', url: 'https://proj.example.com/mcp', headers: { 'X-Key': 'SECRET_P' } },
    });
    // `parley` кладёт сам Parley; `broken` и `nocmd` не разбираются.
    expect(await readClaudeEntry(options(claudeFile, 'parley'))).toBeNull();
    expect(await readClaudeEntry(options(claudeFile, 'broken'))).toBeNull();
    expect(await readClaudeEntry(options(claudeFile, 'nocmd'))).toBeNull();
    expect(await readClaudeEntry(options(claudeFile, 'absent'))).toBeNull();
  });

  it('Codex: env_vars и env_http_headers становятся ссылками ${VAR}, подсказки переноса на месте', async () => {
    const filesystem = await readCodexEntry(options(codexFile, 'filesystem'));
    expect(filesystem?.transport).toMatchObject({
      kind: 'stdio',
      command: 'npx',
      cwd: '/srv/work',
      env: {
        API_TOKEN: 'значение-наружу-не-выходит',
        LOG_LEVEL: 'debug',
        FS_ROOT: '${FS_ROOT}',
      },
    });

    const ocean = await readCodexEntry(options(codexFile, 'ocean'));
    expect(ocean?.transport).toMatchObject({
      kind: 'http',
      url: 'https://mcp.example.test/ocean?region=eu#panel',
      headers: { 'X-Api-Key': 'ключ-наружу-не-выходит', 'X-Tenant': '${OCEAN_TENANT}' },
    });
    expect(ocean?.auth).toBe('headers');
    // `bearer_token_env_var` называет переменную с токеном: сервер шлёт `Authorization`.
    expect(await readCodexEntry(options(codexFile, 'authenticated'))).toMatchObject({
      transport: { headers: { Authorization: 'Bearer ${OCEAN_BEARER}' } },
    });

    const context7 = await readCodexEntry(options(codexFile, 'context7'));
    expect(context7).toMatchObject({
      transport: { kind: 'stdio', command: '~/.codex/bin/context7-mcp' },
      hints: { allowTools: ['resolve-library-id', 'query-docs'], timeoutSec: 90 },
    });
    expect(await readCodexEntry(options(codexFile, 'parley'))).toBeNull();
  });

  it('Qwen: includeTools и timeout уходят в подсказки, oauth остаётся oauth (§4.5)', async () => {
    const linear = await readQwenEntry(options(qwenFile, 'linear'));
    expect(linear).toMatchObject({
      transport: {
        kind: 'stdio',
        command: 'npx',
        args: ['-y', '@linear/mcp-server', '--verbose'],
        cwd: '~/fixtures/linear',
        env: { LINEAR_API_KEY: 'linear_fixture_token', NODE_ENV: 'production' },
      },
      auth: 'none',
      hints: { allowTools: ['search_issues', 'get_issue'], timeoutSec: 15 },
    });

    // `url` — SSE, `httpUrl` с блоком `oauth` — HTTP и вход OAuth: токены провайдера не переносятся.
    expect(await readQwenEntry(options(qwenFile, 'github'))).toMatchObject({
      transport: { kind: 'sse', headers: { Authorization: 'Bearer ghp_fixture_token' } },
      auth: 'headers',
    });
    expect(await readQwenEntry(options(qwenFile, 'notion'))).toMatchObject({ auth: 'oauth' });
    expect(await readQwenEntry(options(qwenFile, 'parley'))).toBeNull();
    expect(await readQwenEntry(options(qwenFile, 'broken-entry'))).toBeNull();
  });

  it('OpenCode: local и remote с значениями environment и headers; parley и битая запись — null', async () => {
    const context7 = await readOpenCodeEntry(options(openCodeFile, 'context7'));
    expect(context7).toMatchObject({
      transport: {
        kind: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        env: { CONTEXT7_API_KEY: 'ctx7-fake-secret-value' },
      },
      auth: 'none',
    });
    const jsonFile = path.join(FIXTURES, 'opencode/home/.config/opencode/opencode.json');
    expect(await readOpenCodeEntry(options(jsonFile, 'playwright'))).toMatchObject({
      transport: { kind: 'http', headers: { Authorization: 'Bearer fake-token-value-123' } },
      auth: 'headers',
    });
    expect(await readOpenCodeEntry(options(openCodeFile, 'parley'))).toBeNull();
    expect(await readOpenCodeEntry(options(openCodeFile, 'typo'))).toBeNull();
  });

  it('Kimi: стиль Claude со значениями env и headers', async () => {
    expect(await readKimiEntry(options(kimiFile, 'github'))).toMatchObject({
      transport: {
        kind: 'stdio',
        command: 'npx',
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_FAKEvalue0000000000000000000000' },
      },
      auth: 'none',
    });
    expect(await readKimiEntry(options(kimiFile, 'linear'))).toMatchObject({
      transport: {
        kind: 'http',
        headers: { Authorization: 'Bearer fake-linear-token-value', 'X-Request-Tags': 'discovery-test' },
      },
      auth: 'headers',
    });
    expect(await readKimiEntry(options(kimiFile, 'browser'))).toMatchObject({
      transport: { kind: 'sse', url: 'https://mcp.browser.invalid/events' },
    });
    expect(await readKimiEntry(options(kimiFile, 'parley'))).toBeNull();
  });

  it('Grok: env и headers со значениями, bearer_token_env_var — ссылка ${VAR}', async () => {
    const filesystem = await readGrokEntry(options(grokFile, 'filesystem'));
    expect(filesystem).toMatchObject({
      transport: {
        kind: 'stdio',
        command: 'npx',
        args: ['-y', '@example/server-filesystem', '/srv/notes'],
        cwd: '/srv',
        env: { NOTES_TOKEN: 'secret-from-user', LOG_LEVEL: 'debug' },
      },
      auth: 'none',
    });
    expect(await readGrokEntry(options(grokFile, 'web'))).toMatchObject({
      transport: { headers: { Authorization: 'Bearer secret-token', 'X-Trace': 'on' } },
      auth: 'headers',
    });
    expect(await readGrokEntry(options(grokFile, 'bearer'))).toMatchObject({
      transport: { headers: { Authorization: 'Bearer ${EXAMPLE_BEARER_TOKEN}' } },
      auth: 'headers',
    });
    expect(await readGrokEntry(options(grokFile, 'parley'))).toBeNull();
  });
});

describe('readEntryValues и читатель — один разбор (§4.6)', () => {
  it('наружу по-прежнему идут пустые карты транспорта, имена ключей — отдельным списком', async () => {
    const codex = await discoverCodex({
      userHome: HOME,
      env: { CODEX_HOME: path.join(FIXTURES, 'codex/home/.codex') },
    });
    const filesystem = codex.servers.find((server) => server.name === 'filesystem');
    // Тот же конфиг: читатель отдаёт имена, значения видит только перенос.
    expect(filesystem).toMatchObject({
      transport: { kind: 'stdio', env: {}, cwd: '/srv/work' },
      envKeys: ['API_TOKEN', 'LOG_LEVEL', 'FS_ROOT'],
      headerKeys: [],
    });
    const valued = await readCodexEntry(options(codexFile, 'filesystem'));
    expect(Object.keys(valued?.transport.kind === 'stdio' ? valued.transport.env : {})).toEqual([
      'API_TOKEN',
      'LOG_LEVEL',
      'FS_ROOT',
    ]);
  });
});
