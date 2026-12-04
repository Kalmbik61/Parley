/**
 * Читатель конфигов Qwen Code (план 2026-12-04, §4.6, T3.3). Фикстуры — выдуманные конфиги из
 * `test/fixtures/mcp-discovery/qwen/`; домашний каталог, папка проекта и системный файл лежат во
 * временной папке, настоящий `~` не читается.
 */
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint } from '@parley/core';
import type { DiscoveredScope } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverQwen, readQwenMcpServers } from './qwen.js';
import type { QwenDiscoveredServer, QwenDiscoveryResult } from './qwen.js';

const fixtures = fileURLToPath(new URL('../../test/fixtures/mcp-discovery/qwen/', import.meta.url));

interface Tree {
  home: string;
  project: string;
  /** Путь системного файла: он задаётся через `QWEN_CODE_SYSTEM_SETTINGS_PATH`, сам файл может отсутствовать. */
  system: string;
  env: NodeJS.ProcessEnv;
}

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-mcp-qwen-')));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Каталог с фикстурными файлами на месте: `<дом>/.qwen`, `<проект>/.qwen` и системный файл. */
async function tree(
  files: { user?: string; project?: string; system?: string } = {},
): Promise<Tree> {
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const system = path.join(root, 'system', 'settings.json');
  await mkdir(path.join(home, '.qwen'), { recursive: true });
  await mkdir(path.join(project, '.qwen'), { recursive: true });
  await mkdir(path.dirname(system), { recursive: true });
  if (files.user !== undefined)
    await copyFile(path.join(fixtures, files.user), path.join(home, '.qwen', 'settings.json'));
  if (files.project !== undefined)
    await copyFile(
      path.join(fixtures, files.project),
      path.join(project, '.qwen', 'settings.json'),
    );
  if (files.system !== undefined) await copyFile(path.join(fixtures, files.system), system);
  return { home, project, system, env: { QWEN_CODE_SYSTEM_SETTINGS_PATH: system } };
}

/** Сервер по имени (и, если нужно, по области); отсутствие — ошибка теста. */
function find(
  servers: QwenDiscoveredServer[],
  name: string,
  scope?: DiscoveredScope,
): QwenDiscoveredServer {
  const hit = servers.find(
    (server) => server.name === name && (scope === undefined || server.scope === scope),
  );
  if (hit === undefined)
    throw new Error(`server "${name}"${scope ? ` (${scope})` : ''} not discovered`);
  return hit;
}

describe('discoverQwen: файлы и области', () => {
  it('читает пользовательский, проектный и системный файлы', async () => {
    const t = await tree({
      user: 'user-settings.json',
      project: 'project-settings.json',
      system: 'system-settings.json',
    });
    const result = await discoverQwen({ userHome: t.home, project: t.project, env: t.env });
    expect(result.servers.map((server) => server.name).sort()).toEqual([
      'github',
      'internal-wiki',
      'linear',
      'linear',
      'notion',
      'playwright',
    ]);
    expect(find(result.servers, 'linear', 'user').scope).toBe('user');
    expect(find(result.servers, 'linear', 'user').file).toBe(
      path.join(t.home, '.qwen', 'settings.json'),
    );
    expect(find(result.servers, 'playwright').scope).toBe('project');
    expect(find(result.servers, 'playwright').file).toBe(
      path.join(t.project, '.qwen', 'settings.json'),
    );
    // Системный файл — та же область пользователя, но другой путь.
    const system = find(result.servers, 'internal-wiki');
    expect(system.scope).toBe('user');
    expect(system.file).toBe(t.system);
    // В пользовательской фикстуре две битые записи — они дают диагностику, а не исключение.
    expect(result.diagnostics).toHaveLength(2);
  });

  it('без project читает только пользовательский и системный файлы', async () => {
    const t = await tree({
      user: 'user-settings.json',
      project: 'project-settings.json',
      system: 'system-settings.json',
    });
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(result.servers.some((server) => server.name === 'playwright')).toBe(false);
    expect(result.servers.some((server) => server.file === t.system)).toBe(true);
  });

  it('абсолютный $QWEN_HOME задаёт каталог пользователя; относительный игнорируется', async () => {
    const t = await tree({ system: 'system-settings.json' });
    const qwenHome = path.join(root, 'qwen-profile');
    await mkdir(qwenHome, { recursive: true });
    await copyFile(path.join(fixtures, 'user-settings.json'), path.join(qwenHome, 'settings.json'));
    const absolute = await discoverQwen({
      userHome: t.home,
      env: { ...t.env, QWEN_HOME: qwenHome },
    });
    expect(absolute.servers.some((server) => server.name === 'github')).toBe(true);
    expect(find(absolute.servers, 'github').file).toBe(path.join(qwenHome, 'settings.json'));
    const relative = await discoverQwen({
      userHome: t.home,
      env: { ...t.env, QWEN_HOME: 'qwen-profile' },
    });
    expect(relative.servers.some((server) => server.name === 'github')).toBe(false);
  });

  it('один и тот же файл под двумя именами читается один раз', async () => {
    const t = await tree({ user: 'user-settings.json', system: 'system-settings.json' });
    // Проект = дом: `<проект>/.qwen/settings.json` и пользовательский файл — один и тот же файл.
    const result = await discoverQwen({ userHome: t.home, project: t.home, env: t.env });
    expect(result.servers.filter((server) => server.name === 'github')).toHaveLength(1);
    expect(result.servers.filter((server) => server.name === 'internal-wiki')).toHaveLength(1);
  });

  it('нет файлов — пусто и это не диагностика', async () => {
    const t = await tree();
    const result = await discoverQwen({ userHome: t.home, project: t.project, env: t.env });
    expect(result).toEqual({ servers: [], diagnostics: [] });
  });

  it('файл без mcpServers даёт пустой результат', async () => {
    const t = await tree();
    await writeFile(
      path.join(t.home, '.qwen', 'settings.json'),
      '{"general":{"theme":"Light"}}\n',
      'utf8',
    );
    const result = await discoverQwen({ userHome: t.home, project: t.project, env: t.env });
    expect(result).toEqual({ servers: [], diagnostics: [] });
  });
});

describe('discoverQwen: транспорты', () => {
  it('url — SSE, httpUrl — streamable HTTP, command — stdio', async () => {
    const t = await tree({ user: 'user-settings.json' });
    const { servers } = await discoverQwen({ userHome: t.home, env: t.env });
    expect(find(servers, 'github').transport).toEqual({
      kind: 'sse',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: {},
    });
    expect(find(servers, 'notion').transport).toEqual({
      kind: 'http',
      url: 'https://mcp.notion.com/mcp',
      headers: {},
    });
    expect(find(servers, 'linear').transport).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', '@linear/mcp-server', '--verbose'],
      env: {},
      cwd: '~/fixtures/linear',
    });
  });

  it('комментарии, BOM и висячие запятые в файле настроек разбор не ломают', async () => {
    const t = await tree();
    await writeFile(
      path.join(t.home, '.qwen', 'settings.json'),
      '\uFEFF{\n  // от Qwen CLI\n  "mcpServers": { "gpt": { "command": "uvx", "args": ["mcp[cli]",], }, },\n}\n',
      'utf8',
    );
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(result.diagnostics).toEqual([]);
    expect(find(result.servers, 'gpt').transport).toMatchObject({
      kind: 'stdio',
      command: 'uvx',
      args: ['mcp[cli]'],
    });
  });

  it('запись без транспорта и запись не-объект — диагностика с путём, остальные серверы найдены', async () => {
    const t = await tree({ user: 'user-settings.json' });
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    const file = path.join(t.home, '.qwen', 'settings.json');
    expect(result.diagnostics).toEqual([
      { file, message: 'mcpServers.broken-entry is not an object' },
      { file, message: 'mcpServers.no-transport has none of httpUrl, url, command' },
    ]);
    expect(result.servers.map((server) => server.name)).toEqual(['linear', 'github', 'notion']);
  });

  it('битый файл — диагностика с путём, без исключения; другие файлы читаются', async () => {
    const t = await tree({ system: 'system-settings.json' });
    const file = path.join(t.home, '.qwen', 'settings.json');
    await writeFile(
      file,
      '{\n  // комментарий не спасает: значение поля отсутствует\n  "mcpServers": { "broken": { "command": }, },\n}\n',
      'utf8',
    );
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.file).toBe(file);
    expect(result.diagnostics[0]?.message).toContain('is not valid JSON');
    expect(result.servers.map((server) => server.name)).toEqual(['internal-wiki']);
  });

  it('mcpServers не объект — диагностика с путём', async () => {
    const t = await tree();
    await writeFile(path.join(t.home, '.qwen', 'settings.json'), '{"mcpServers":[]}\n', 'utf8');
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(result).toEqual({
      servers: [],
      diagnostics: [
        {
          file: path.join(t.home, '.qwen', 'settings.json'),
          message: 'mcpServers is not an object',
        },
      ],
    });
  });

  it('нечитаемый файл — диагностика, а не исключение', async () => {
    const t = await tree();
    await mkdir(path.join(t.home, '.qwen', 'settings.json'), { recursive: true });
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(result.servers).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.file).toBe(path.join(t.home, '.qwen', 'settings.json'));
    expect(result.diagnostics[0]?.message).toMatch(/cannot be read/);
  });

  it('пустой url и нестроковые args считаются отсутствующими', async () => {
    const t = await tree();
    await writeFile(
      path.join(t.home, '.qwen', 'settings.json'),
      '{"mcpServers":{"a":{"url":"  "},"b":{"command":"node","args":["-y",5]}}}\n',
      'utf8',
    );
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(find(result.servers, 'b').transport).toMatchObject({ args: ['-y'] });
    expect(result.diagnostics).toEqual([
      {
        file: path.join(t.home, '.qwen', 'settings.json'),
        message: 'mcpServers.a has none of httpUrl, url, command',
      },
    ]);
  });
});

describe('discoverQwen: секреты', () => {
  it('значения env и headers наружу не выходят, имена — в envKeys и headerKeys', async () => {
    const t = await tree({ user: 'user-settings.json', system: 'system-settings.json' });
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(find(result.servers, 'linear').envKeys).toEqual(['LINEAR_API_KEY', 'NODE_ENV']);
    expect(find(result.servers, 'github').headerKeys).toEqual(['Authorization']);
    expect(find(result.servers, 'internal-wiki').headerKeys).toEqual(['X-Fixture-Token']);
    // У stdio заголовков нет, у HTTP/SSE — нет env: лишние имена не плодятся.
    expect(find(result.servers, 'notion').envKeys).toEqual([]);
    for (const server of result.servers) {
      expect(server.transport.env ?? {}).toEqual({});
      expect(server.transport.headers ?? {}).toEqual({});
    }
    const dumped = JSON.stringify(result);
    for (const secret of [
      'linear_fixture_token',
      'ghp_fixture_token',
      'wiki_fixture_token',
      'Bearer ghp',
    ]) {
      expect(dumped).not.toContain(secret);
    }
  });

  it('битый файл: значение рядом с местом ошибки в диагностику не попадает', async () => {
    const t = await tree();
    const file = path.join(t.home, '.qwen', 'settings.json');
    // V8 в части сообщений добавляет фрагмент текста вокруг позиции (`..."YZ"}},"b":]}}"`):
    // в диагностику уходит только форма без фрагмента исходника.
    await writeFile(file, '{"mcpServers":{"a":{"env":{"KEY":"SECRET-XYZ"}},"b":]}}\n', 'utf8');
    const result = await discoverQwen({ userHome: t.home, env: t.env });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toEqual({
      file,
      message: expect.stringMatching(/^is not valid JSON( at line \d+, column \d+)?$/),
    });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|XYZ|KEY/);
  });
});

describe('discoverQwen: поля расширения и auth', () => {
  it('timeout, trust, includeTools и excludeTools возвращаются полем qwen', async () => {
    const t = await tree({ user: 'user-settings.json', system: 'system-settings.json' });
    const { servers } = await discoverQwen({ userHome: t.home, env: t.env });
    expect(find(servers, 'linear').qwen).toEqual({
      timeoutMs: 15000,
      trust: false,
      includeTools: ['search_issues', 'get_issue'],
      excludeTools: ['create_comment'],
    });
    expect(find(servers, 'github').qwen).toEqual({ trust: true });
    expect(find(servers, 'notion').qwen).toEqual({ timeoutMs: 30000 });
    expect(find(servers, 'internal-wiki').qwen).toEqual({ timeoutMs: 60000 });
  });

  it('запись без этих полей не получает поле qwen', async () => {
    const t = await tree({ project: 'project-settings.json' });
    const { servers } = await discoverQwen({ userHome: t.home, project: t.project, env: t.env });
    expect(find(servers, 'linear', 'project')).not.toHaveProperty('qwen');
  });

  it('auth: oauth > headers > none', async () => {
    const t = await tree({ user: 'user-settings.json' });
    const { servers } = await discoverQwen({ userHome: t.home, env: t.env });
    expect(find(servers, 'notion').auth).toBe('oauth');
    expect(find(servers, 'github').auth).toBe('headers');
    expect(find(servers, 'linear').auth).toBe('none');
  });
});

describe('discoverQwen: сервер parley и отпечаток', () => {
  it('запись parley пропущена во всех трёх файлах', async () => {
    const t = await tree({ user: 'user-settings.json', system: 'system-settings.json' });
    await writeFile(
      path.join(t.project, '.qwen', 'settings.json'),
      '{"mcpServers":{"parley":{"command":"parley"}}}\n',
      'utf8',
    );
    const result = await discoverQwen({ userHome: t.home, project: t.project, env: t.env });
    expect(result.servers.filter((server) => server.name === 'parley')).toEqual([]);
    expect(result.diagnostics).toHaveLength(2);
  });

  it('fingerprint считается из транспорта с тем же userHome и совпадает у одной и той же записи в двух файлах', async () => {
    const t = await tree({ user: 'user-settings.json', project: 'project-settings.json' });
    const { servers } = await discoverQwen({ userHome: t.home, project: t.project, env: t.env });
    const user = find(servers, 'linear', 'user');
    const project = find(servers, 'linear', 'project');
    expect(user.fingerprint).toBe(fingerprint(user.transport, { userHome: t.home }));
    expect(project.fingerprint).toBe(user.fingerprint);
    expect(find(servers, 'github').fingerprint).toBe(
      fingerprint(
        { kind: 'sse', url: 'https://api.githubcopilot.com/mcp/', headers: {} },
        { userHome: t.home },
      ),
    );
  });

  it('readQwenMcpServers — тот же читатель в общем виде контракта', async () => {
    const t = await tree({ user: 'user-settings.json' });
    const result: QwenDiscoveryResult = await discoverQwen({ userHome: t.home, env: t.env });
    const viaReader = await readQwenMcpServers({ userHome: t.home, env: t.env });
    expect(viaReader.servers.map((server) => server.name)).toEqual(
      result.servers.map((server) => server.name),
    );
  });
});
