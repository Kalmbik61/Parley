import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  claudeAddressAdapter,
  claudeTokenAdapter,
  OWN_SANDBOX_ADAPTERS,
  OWN_SANDBOX_ENV,
  ownSandboxAdapter,
  ownSandboxEnv,
  ownSandboxPath,
  type OwnCliAdapter,
} from './own-adapter.js';
import { customProviderEntry } from '../custom-providers.js';
import { OWN_ENV_ALLOW, PROVIDERS, type ProviderEntry } from '../providers.js';

/** Запись с id: адаптер по реестру выбирает id. */
const entryOf = (id: string): ProviderEntry => ({ ...PROVIDERS.codex, id });
const OWN = customProviderEntry({
  id: 'custom-test', label: 'Test', preset: null, baseUrl: 'https://gateway.example.com/api', auth: 'api-key',
  models: { opus: 'm', sonnet: 'm', haiku: 'm', subagent: 'm' }, contextWindow: null, linkClaude: false,
});

/** Адаптер-заглушка. */
const STUB: OwnCliAdapter = {
  provider: 'stub',
  env: (layout) => ({ STUB_HOME: path.join(layout.state, 'stub'), HOME: '/adapter/must/not/win', GIT_CONFIG_GLOBAL: '/adapter/git' }),
  args: ['--no-sandbox', '--yes'],
  login: { files: (home) => [{ from: path.join(home, '.stub', 'auth.json'), to: 'stub/auth.json' }] },
  feedRoot: (layout) => path.join(layout.state, 'stub', 'history'),
  proxy: { domains: ['api.stub.test'], via: 'env' },
  mcp: 'json-file',
  signals: 'http-hooks',
  readAllow: (home) => [path.join(home, '.stub', 'bin')],
  secretEnv: ['STUB_API_KEY'],
};

describe('адаптер CLI общей песочницы (12.4)', () => {
  it('общим путём идут Codex, Kimi, Qwen, GLM и свой провайдер с адресом; claude по подписке и прочие — нет', () => {
    expect(Object.keys(OWN_SANDBOX_ADAPTERS)).toEqual(['codex', 'kimi', 'qwen']);
    expect(ownSandboxAdapter(PROVIDERS.codex)).toMatchObject({ provider: 'codex', proxy: { domains: ['chatgpt.com'] } });
    expect(ownSandboxAdapter(PROVIDERS.kimi)).toMatchObject({ provider: 'kimi', prelude: ['login'], signals: 'kimi-wire' });
    expect(ownSandboxAdapter(PROVIDERS.qwen)).toMatchObject({ provider: 'qwen', signals: 'qwen-hook' });
    expect(ownSandboxAdapter(PROVIDERS.claude)).toBeUndefined();
    expect(ownSandboxAdapter(PROVIDERS.glm)).toMatchObject({ provider: 'glm', proxy: { domains: [new URL(PROVIDERS.glm.runner.env!.ANTHROPIC_BASE_URL!).hostname] } });
    expect(ownSandboxAdapter(OWN)).toMatchObject({ provider: 'custom-test', proxy: { domains: ['gateway.example.com'], via: 'env' } });
  });

  it('реестр подставляется; имена прототипа объекта — не адаптеры', () => {
    expect(ownSandboxAdapter(entryOf('stub'), { stub: STUB })).toBe(STUB);
    expect(ownSandboxAdapter(entryOf('toString'), { stub: STUB })).toBeUndefined();
    expect(ownSandboxAdapter(entryOf('__proto__'), { stub: STUB })).toBeUndefined();
  });
});

describe('Claude с адресом (12.5)', () => {
  const adapter = claudeAddressAdapter(OWN);
  const KEY = 'fake-key-0123456789-ABCDEFGHIJKLMNOPQRST';

  it('режим dontAsk; дом и временная папка CLI — в state; входа файлом нет', () => {
    expect(adapter.args).toEqual(['--permission-mode', 'dontAsk']);
    expect(adapter.env({ state: '/a/state', home: '/a/state/home' })).toMatchObject({ CLAUDE_CONFIG_DIR: '/a/state/claude', CLAUDE_CODE_TMPDIR: '/a/state/claude-tmp' });
    // Без неё агент не видит описаний инструментов Parley: промежуточный адрес не раскрывает `tool_reference`.
    expect(adapter.env({ state: '/a/state', home: '/a/state/home' })).toMatchObject({ ENABLE_TOOL_SEARCH: 'false' });
    expect(adapter.login.files('/Users/human')).toEqual([]);
    expect(adapter.feedRoot({ state: '/a/state', home: '/a/state/home' })).toBe('/a/state/claude/projects');
  });

  it('засев: вводный экран и доверие только к копии; из ключа x-api-key — хвост, он же секрет; токен в файл не попадает', () => {
    const token = adapter.seed!({ copy: '/real/clone', env: { ANTHROPIC_AUTH_TOKEN: KEY } });
    expect(token.files.map(file => file.to)).toEqual(['claude/.claude.json']);
    expect(JSON.parse(token.files[0]!.text)).toEqual({ hasCompletedOnboarding: true, projects: { '/real/clone': { hasTrustDialogAccepted: true } } });
    expect(token.secrets).toEqual([]);
    const key = adapter.seed!({ copy: '/real/clone', env: { ANTHROPIC_API_KEY: KEY } });
    expect(JSON.parse(key.files[0]!.text).customApiKeyResponses).toEqual({ approved: [KEY.slice(-20)], rejected: [] });
    expect(key.files[0]!.text).not.toContain(KEY);
    expect(key.secrets).toEqual([KEY.slice(-20)]);
  });

  it('читать дополнительно — версии CLI и управляемые настройки; ничего из ~/.claude', () => {
    expect(adapter.readAllow('/Users/human')).toEqual(['/Users/human/.local/share/claude/versions', '/Library/Application Support/ClaudeCode']);
  });

  it('адрес, который прокси не пропустит, — адаптера нет, ошибка', () => {
    expect(() => claudeAddressAdapter(customProviderEntry({ ...OWN.custom!, baseUrl: 'http://127.0.0.1:8080' }))).toThrow('cannot be reached through the sandbox proxy');
  });
});

describe('Claude по подписке с токеном (12.11)', () => {
  it('адаптер — только встроенной записи claude и только при подключённом токене; аккаунту подписки и остальным он ничего не меняет', () => {
    expect(ownSandboxAdapter(PROVIDERS.claude, undefined, true)).toBe(claudeTokenAdapter);
    expect(ownSandboxAdapter(PROVIDERS.claude, undefined, false)).toBeUndefined();
    const account: ProviderEntry = { ...PROVIDERS.claude, id: 'claude-2', account: {} as NonNullable<ProviderEntry['account']> };
    expect(ownSandboxAdapter(account, undefined, true)).toBeUndefined();
    expect(ownSandboxAdapter(PROVIDERS.codex, undefined, true)).toBe(OWN_SANDBOX_ADAPTERS.codex);
    expect(ownSandboxAdapter(PROVIDERS.glm, undefined, true)).toMatchObject({ provider: 'glm' });
  });

  it('вход — дескриптором 3: ни переменной с токеном, ни файла входа; наружу — только api.anthropic.com; инструменты Parley сразу в запросе', () => {
    const env = claudeTokenAdapter.env({ state: '/w/state', home: '/w/state/home' });
    expect(env).toMatchObject({
      CLAUDE_CONFIG_DIR: '/w/state/claude', CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_TOOL_SEARCH: 'false',
    });
    expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(claudeTokenAdapter).toMatchObject({ token: true, args: ['--permission-mode', 'dontAsk'], proxy: { domains: ['api.anthropic.com'], via: 'env' }, signals: 'http-hooks' });
    expect(claudeTokenAdapter.login.files('/home/u')).toEqual([]);
    expect(claudeTokenAdapter.readAllow('/home/u')).toEqual(claudeAddressAdapter(OWN).readAllow('/home/u'));
    // У Claude с адресом окружение прежнее: ни дескриптора, ни признака токена.
    expect(claudeAddressAdapter(OWN).env({ state: '/w/state', home: '/w/state/home' })).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR');
    expect(claudeAddressAdapter(OWN).token).toBeUndefined();
  });
});

describe('ownSandboxEnv (Р4, Р6, Р8)', () => {
  const layout = { state: '/a/state', home: '/a/state/home' };
  const inherited = {
    PATH: '/usr/bin:/bin:/opt/homebrew/bin', HOME: '/Users/human', USER: 'human', LANG: 'en_US.UTF-8',
    SSH_AUTH_SOCK: '/tmp/agent.sock', GH_TOKEN: 'gh', STUB_API_KEY: 'k', HTTPS_PROXY: 'http://evil:1', NODE_OPTIONS: '--require x',
  };
  const planEnv = { PARLEY_SESSION_ID: 's-01', TMPDIR: '/a/clone/.parley-tmp' };
  const env = ownSandboxEnv({ inherited, planEnv, layout, adapter: STUB, proxyPort: 4242, gitDir: '/opt/homebrew/bin' });

  it('только список Parley из окружения хоста; секреты и чужие переменные не проходят', () => {
    for (const name of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'STUB_API_KEY', 'NODE_OPTIONS']) expect(env, name).not.toHaveProperty(name);
    for (const name of Object.keys(env)) {
      const known = OWN_ENV_ALLOW.includes(name) || name in planEnv || name.startsWith('GIT_') || name.startsWith('STUB_') ||
        ['npm_config_cache', 'npm_config_store_dir', 'PIP_CACHE_DIR', 'UV_CACHE_DIR', 'GOPATH', 'GOCACHE', 'GOMODCACHE',
          'TMPPREFIX', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', OWN_SANDBOX_ENV].includes(name);
      expect(known, name).toBe(true);
    }
  });

  it('HOME — state/home, TMPDIR — в копии, кэши инструментов — в state; адаптер HOME и git не перекрывает', () => {
    expect(env.HOME).toBe('/a/state/home');
    expect(env.TMPDIR).toBe('/a/clone/.parley-tmp');
    expect(env.TMPPREFIX).toBe('/a/clone/.parley-tmp/zsh');
    expect(env.STUB_HOME).toBe('/a/state/stub');
    expect(env).toMatchObject({
      npm_config_cache: '/a/state/cache/npm', npm_config_store_dir: '/a/state/cache/pnpm-store', PIP_CACHE_DIR: '/a/state/cache/pip',
      UV_CACHE_DIR: '/a/state/cache/uv', GOPATH: '/a/state/go', GOCACHE: '/a/state/cache/go-build', GOMODCACHE: '/a/state/go/pkg/mod',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    });
  });

  it('прокси хоста, NO_PROXY на 127.0.0.1 и localhost, NODE_USE_ENV_PROXY, признак общей песочницы', () => {
    expect(env).toMatchObject({
      HTTPS_PROXY: 'http://127.0.0.1:4242', HTTP_PROXY: 'http://127.0.0.1:4242', https_proxy: 'http://127.0.0.1:4242', http_proxy: 'http://127.0.0.1:4242',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1', [OWN_SANDBOX_ENV]: '1',
    });
  });

  it('настоящий git в PATH раньше /usr/bin; без него PATH как есть', () => {
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin');
    expect(ownSandboxPath('/usr/bin:/bin', undefined)).toBe('/usr/bin:/bin');
    expect(ownSandboxPath(undefined, '/x/bin')).toBe('/x/bin');
  });
});
