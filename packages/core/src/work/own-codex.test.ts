import path from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';

import { OWN_COPY_MAX_MINUTES } from './board-dispatch.js';
import { codexOwnAdapter, OWN_CODEX_DIRECT_TOOLS, OWN_LOGIN_MARGIN_MINUTES, ownCodexConfig, ownCodexLogin, ownCodexProjectArgs, OwnLoginError } from './own-codex.js';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const NEED = (OWN_COPY_MAX_MINUTES + OWN_LOGIN_MARGIN_MINUTES) * 60;
const REFRESH = 'fake-refresh-token-0123456789';
/** Выдуманный JWT: ни одного значения от человека. */
const jwt = (payload: object) => `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.ZmFrZQ`;
const login = (extra: object = {}, tokens: object = {}) => JSON.stringify({
  auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: '2026-12-01T00:00:00Z',
  tokens: { id_token: jwt({ exp: 1 }), access_token: jwt({ exp: NOW / 1000 + NEED }), refresh_token: REFRESH, account_id: 'acct-fake', ...tokens },
  ...extra,
});
const problem = (text: string): string => {
  try { ownCodexLogin(text, NOW); return 'ok'; } catch (error) {
    expect(error).toBeInstanceOf(OwnLoginError);
    expect((error as Error).message).not.toContain('fake');
    return (error as OwnLoginError).problem;
  }
};

describe('вход Codex для запуска own (12.7)', () => {
  it('копия: поля перечислены явно, refresh-токен — пустая строка, ключ API и незнакомые поля не переносятся', () => {
    const copy = ownCodexLogin(login({ OPENAI_API_KEY: 'fake-api-key', agent_identity: 'fake-long-lived' }, { next_token: 'fake-next' }), NOW);
    expect(JSON.parse(copy)).toEqual({
      auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: '2026-12-01T00:00:00Z',
      tokens: { id_token: jwt({ exp: 1 }), access_token: jwt({ exp: NOW / 1000 + NEED }), refresh_token: '', account_id: 'acct-fake' },
    });
    for (const part of [REFRESH, 'fake-api-key', 'fake-long-lived', 'fake-next']) expect(copy).not.toContain(part);
  });

  it('срок: предел запуска с запасом; на секунду меньше и истёкший — expired; без exp — unsupported', () => {
    expect(problem(login())).toBe('ok');
    expect(problem(login({}, { access_token: jwt({ exp: NOW / 1000 + NEED - 1 }) }))).toBe('expired');
    expect(problem(login({}, { access_token: jwt({ exp: NOW / 1000 - 60 }) }))).toBe('expired');
    for (const access of [jwt({}), jwt({ exp: 'soon' }), 'fake-opaque-token']) expect(problem(login({}, { access_token: access }))).toBe('unsupported');
  });

  it('вход ключом API, другой вид входа, неполный и битый файл — unsupported', () => {
    expect(problem(JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fake-key' }))).toBe('unsupported');
    expect(problem(login({ auth_mode: 'chatgptAuthTokens' }))).toBe('unsupported');
    expect(problem(login({ tokens: null }))).toBe('unsupported');
    for (const missing of ['id_token', 'access_token', 'account_id']) expect(problem(login({}, { [missing]: '' })), missing).toBe('unsupported');
    for (const text of ['', '[]', 'null', '{"tokens": {"access_token": "fake']) expect(problem(text)).toBe('unsupported');
    // Старый файл без `auth_mode` — тоже вход через ChatGPT.
    expect(problem(login({ auth_mode: undefined }))).toBe('ok');
  });
});

describe('адаптер Codex (12.7)', () => {
  const layout = { state: '/w/state', home: '/w/state/home' };

  it('дом, лента, вход, чтение и домены; обновление входа закрыто', () => {
    expect(codexOwnAdapter.env(layout)).toEqual({ CODEX_HOME: '/w/state/codex' });
    expect(codexOwnAdapter.feedRoot(layout)).toBe('/w/state/codex/sessions');
    expect(codexOwnAdapter.login.files('/u')).toEqual([{ from: path.join('/u', '.codex', 'auth.json'), to: 'codex/auth.json', prepare: ownCodexLogin }]);
    expect(codexOwnAdapter.login).toMatchObject({ homeEnv: 'CODEX_HOME' });
    expect(codexOwnAdapter.readAllow('/u')).toEqual(['/u/.codex/packages']);
    expect(codexOwnAdapter.proxy).toEqual({ domains: ['chatgpt.com'], via: 'env', signIn: 'auth.openai.com' });
    expect(codexOwnAdapter.caEnv).toBe('CODEX_CA_CERTIFICATE');
    expect(codexOwnAdapter.args).toEqual([
      '--dangerously-bypass-approvals-and-sandbox', '--disable', 'hooks', '--disable', 'apps', '--disable', 'image_generation', '-c', 'web_search="disabled"',
      '-c', 'cli_auth_credentials_store="file"',
    ]);
  });

  it('серверы MCP проекта выключены по именам; своя таблица parley и битый файл — отказ без цитаты файла', () => {
    expect(ownCodexProjectArgs('model = "x"\n')).toEqual([]);
    const args = ownCodexProjectArgs('[mcp_servers.slow]\ncommand = "x"\nrequired = true\n[mcp_servers."a.b"]\nurl = "https://h.example/?key=fake-key"\n');
    expect(args[0]).toBe('-c');
    expect(args).toHaveLength(2);
    expect(args[1]).not.toContain('fake-key');
    expect(parse(args[1]!)).toEqual({ mcp_servers: {
      slow: { command: 'false', enabled: false }, 'a.b': { url: 'https://disabled.invalid', enabled: false },
    } });
    expect(() => ownCodexProjectArgs('[mcp_servers.parley]\nenabled = false\n')).toThrow('an MCP server named "parley"');
    expect(() => ownCodexProjectArgs('key = fake-secret\n')).toThrow(/^the project file \.codex\/config\.toml is not valid TOML$/);
  });

  it('config.toml: доверие только к копии, лишнее выключено, прямые инструменты — лишь когда CLI их знает', () => {
    const copy = '/w/a "quoted" \\ folder/clone';
    const config = parse(ownCodexConfig({ copy, directTools: true })) as Record<string, Record<string, unknown>>;
    expect(config.projects).toEqual({ [copy]: { trust_level: 'trusted' } });
    expect(config).toMatchObject({
      check_for_update_on_startup: false, cli_auth_credentials_store: 'file', web_search: 'disabled', analytics: { enabled: false }, feedback: { enabled: false },
      otel: { exporter: 'none', metrics_exporter: 'none', trace_exporter: 'none' }, agents: { enabled: false },
    });
    const { code_mode: codeMode, ...features } = config.features!;
    expect(codeMode).toEqual({ direct_only_tool_namespaces: ['mcp__parley'] });
    expect(Object.values(features).every(value => value === false)).toBe(true);
    expect(Object.keys(features)).toEqual(expect.arrayContaining(['apps', 'hooks', 'plugins', 'image_generation', 'computer_use', 'multi_agent', 'unified_exec_tty']));
    // Тот же ключ проверяет хост до запуска.
    expect((parse(OWN_CODEX_DIRECT_TOOLS) as typeof config).features!.code_mode).toEqual(codeMode);
    expect(ownCodexConfig({ copy, directTools: false })).not.toContain('code_mode');
    expect(codexOwnAdapter.seed!({ copy, env: {}, directTools: true }).files).toEqual([{ to: 'codex/config.toml', text: ownCodexConfig({ copy, directTools: true }) }]);
  });
});
