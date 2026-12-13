import { describe, expect, it } from 'vitest';

import { OwnLoginError } from './own-codex.js';
import { assertQwenProject, OWN_QWEN_NO_REFRESH, OWN_QWEN_TOOLS_OFF, ownQwenLogin, ownQwenSettings, qwenOwnAdapter } from './own-qwen.js';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
/** Выдуманный вход: ни одного значения от человека. */
const login = (tokens: object = {}, extra: object = {}) => JSON.stringify({
  revision: 'r1', baseUrl: 'https://auth.qwen.ai', clientId: 'qwen-code-cli', models: ['m'], modelMetadata: [{ id: 'm' }],
  tokens: { access_token: 'fake-access', refresh_token: 'fake-refresh', token_type: 'Bearer', scope: 'model:invoke', expires_in: 900, expiresAt: NOW + 900_000, ...tokens }, ...extra,
});
const problem = (text: string): string => {
  try { ownQwenLogin(text); return 'ok'; } catch (error) {
    expect(error).toBeInstanceOf(OwnLoginError);
    expect(String((error as Error).message) + String((error as Error).cause)).not.toContain('fake');
    return (error as OwnLoginError).problem;
  }
};

describe('вход Qwen для запуска own (12.9)', () => {
  it('копия: refresh-токена нет, срок далеко, незнакомые поля не переносятся; обновлять пора за 28 с до срока', () => {
    const held = ownQwenLogin(login({ next_secret: 'fake-next' }, { retryAfter: 1, signInAttempt: 'fake-attempt' }));
    expect(JSON.parse(held.text)).toEqual({
      revision: 'r1', baseUrl: 'https://auth.qwen.ai', clientId: 'qwen-code-cli', models: ['m'], modelMetadata: [{ id: 'm' }],
      tokens: { access_token: 'fake-access', refresh_token: OWN_QWEN_NO_REFRESH, token_type: 'Bearer', scope: 'model:invoke', expires_in: 900, expiresAt: NOW + 900_000 + 365 * 86_400_000 },
    });
    expect(held.text).not.toMatch(/fake-(refresh|next|attempt)/);
    expect(held).toMatchObject({ expiresAt: NOW + 900_000, renewAt: NOW + 900_000 - 28_000 });
    expect(OWN_QWEN_NO_REFRESH.length).toBeLessThan(16);
  });

  it('стёртый вход — missing, битый, без срока и чужая служба — unsupported; значения в ошибку не попадают', () => {
    expect(problem(login())).toBe('ok');
    for (const tokens of [{ access_token: '' }, { refresh_token: '' }, { access_token: undefined }]) expect(problem(login(tokens))).toBe('missing');
    expect(problem(login({}, { tokens: undefined }))).toBe('missing');
    for (const text of ['', 'null', '[]', '"fake"', '{"tokens": "fake', login({ expiresAt: 0 }), login({ expiresAt: 'fake' }), login({}, { baseUrl: 'https://fake.example.com' })]) expect(problem(text)).toBe('unsupported');
  });
});

describe('настройки проекта Qwen', () => {
  const refuse = (value: unknown) => () => assertQwenProject(typeof value === 'string' ? value : JSON.stringify(value));

  it('разбор как у CLI: BOM и комментарии можно; битый файл, пустой и массив — отказ без цитаты', () => {
    for (const text of ['{}', '\uFEFF{}', '// x\n{"a": "// not a comment", /* y */ "b": "\\"/*"}']) expect(refuse(text), text).not.toThrow();
    for (const text of ['', '{"fake": 1,}', '[]', 'null', '{"fake"', '/* fake']) expect(refuse(text), text).toThrow(/^the project file \.qwen\/settings\.json is not valid JSON; fix it or remove it$/);
  });

  it.each([
    { permissions: { deny: ['mcp__parley__report'] } }, { permissions: { deny: ['Bash(rm *)', 'mcp__parley'] } }, { permissions: { deny: ['mcp__parley__*'] } }, { permissions: { deny: ['mcp__*'] } },
    { tools: { exclude: ['mcp__parley__check_inbox'] } }, { excludeTools: ['mcp__parley__wait_for'] }, { tools: { disabled: ['mcp__parley__report'] } },
    { mcp: { excluded: ['parley'] } }, { mcp: { excluded: ['other', 'par?e*'] } }, { mcp: { excluded: ['*'] } },
  ])('запрет инструментов Parley — отказ: %j', (settings) => {
    expect(refuse(settings)).toThrow(/forbids the Parley tools/);
  });

  it.each([
    { mcp: { excluded: ['par', 'my.parley', 'parley-old', '(', 7], allowed: ['own'] } }, { permissions: { deny: ['*', 'mcp__parley__report(*)', 'run_shell_command', 'mcp__other__*', 7] } }, { tools: { exclude: ['read_file'], disabled: 'mcp__parley__report' } }, { permissions: [] },
  ])('прочие запреты — воля человека: %j', (settings) => {
    expect(refuse(settings)).not.toThrow();
  });
});

describe('адаптер Qwen', () => {
  const layout = { state: '/a/state', home: '/a/state/home' };

  it('дом и лента — в state, системные настройки — рядом, только на чтение; вопроса человеку нет', () => {
    expect(qwenOwnAdapter.env(layout)).toMatchObject({ QWEN_HOME: '/a/state/qwen', QWEN_CODE_SYSTEM_SETTINGS_PATH: '/a/qwen-system.json', QWEN_CODE_LEGACY_MCP_BLOCKING: '1', QWEN_CODE_LANG: 'en' });
    expect(qwenOwnAdapter.feedRoot(layout)).toBe('/a/state/qwen/projects');
    const url = 'http://127.0.0.1:5000/hooks';
    const mcp = ownQwenSettings({ type: 'stdio', command: '/node', args: ['server.js'], env: { A: '1' } }, url);
    const seed = qwenOwnAdapter.seed!({ copy: '/a/clone', env: { HTTPS_PROXY: 'http://127.0.0.1:6000' }, mcp });
    expect(seed).toMatchObject({ folders: ['qwen/projects'], files: [], secrets: [], fixed: [{ name: 'qwen-system.json' }] });
    const settings = JSON.parse(seed.fixed![0]!.text) as { hooks: Record<string, unknown> };
    expect(settings).toMatchObject({
      proxy: 'http://127.0.0.1:6000', disableAllHooks: false, mcp: { allowed: ['parley'] }, tools: { approvalMode: 'yolo', disabled: OWN_QWEN_TOOLS_OFF },
      security: { auth: { enforcedType: 'qwen-subscription' }, allowedHttpHookUrls: [url] }, mcpServers: { parley: { command: '/node', trust: true } },
    });
    expect(settings.hooks.UserPromptSubmit).toEqual([{ hooks: [expect.objectContaining({ type: 'http', url })] }]);
    expect(JSON.stringify(settings.hooks)).not.toContain('"command"');
    expect(OWN_QWEN_TOOLS_OFF).toContain('ask_user_question');
  });

  it('служебное обновление: без сессии и модели, настройки человека не читаются как команды', () => {
    const renew = qwenOwnAdapter.login.held!.renew;
    if (renew.writes === undefined) throw new Error('Qwen renews in place');
    expect(renew.args).toEqual(['--acp', '--safe-mode']);
    expect(renew.env({ cliHome: '/u/.qwen', service: '/s' })).toMatchObject({ HOME: '/s', QWEN_HOME: '/u/.qwen', QWEN_RUNTIME_DIR: '/s/run' });
    expect(renew.input('/cwd').trim().split('\n').map(line => (JSON.parse(line) as { id: number; method: string }).method)).toEqual(['initialize', 'qwen/control/workspace/model-providers/reload']);
    const writes = new RegExp(`^/u/\\.qwen${renew.writes}`);
    for (const name of ['', '.lock', '.0af3.tmp']) expect(writes.test(`/u/.qwen/subscription_credentials.json${name}`), name).toBe(true);
    for (const name of ['/u/.qwen/settings.json', '/u/.qwen/subscription_credentials.json.x', '/u/.qwen/x/subscription_credentials.json', '/v/.qwen/subscription_credentials.json']) expect(writes.test(name), name).toBe(false);
  });
});
