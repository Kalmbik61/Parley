import path from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';

import { OwnLoginError } from './own-codex.js';
import { kimiOwnAdapter, ownKimiAccount, ownKimiLogin } from './own-kimi.js';

const NOW_SEC = Date.parse('2026-12-12T12:00:00.000Z') / 1000;
/** Выдуманный вход: ни одного значения от человека. */
const login = (extra: object = {}) => JSON.stringify({
  access_token: 'fake-access', refresh_token: 'fake-refresh', expires_at: NOW_SEC + 900, scope: 'kimi-code', token_type: 'Bearer', expires_in: 900, ...extra,
});
const problem = (text: string): string => {
  try { ownKimiLogin(text); return 'ok'; } catch (error) {
    expect(error).toBeInstanceOf(OwnLoginError);
    expect(String((error as Error).message) + String((error as Error).cause)).not.toContain('fake');
    return (error as OwnLoginError).problem;
  }
};

describe('вход Kimi для запуска own (12.8)', () => {
  it('копия: refresh-токен пуст, срок 0, незнакомые поля не переносятся', () => {
    const held = ownKimiLogin(login({ next_secret: 'fake-next' }));
    expect(JSON.parse(held.text)).toEqual({ access_token: 'fake-access', refresh_token: '', expires_at: 0, scope: 'kimi-code', token_type: 'Bearer', expires_in: 900 });
    expect(held.text).not.toMatch(/fake-(refresh|next)/);
    expect(held.expiresAt).toBe((NOW_SEC + 900) * 1000);
  });

  it('обновлять пора чуть позже порога самого CLI: половина срока, но не меньше 300 секунд', () => {
    for (const [expiresIn, threshold] of [[900, 450], [3600, 1800], [400, 300], [undefined, 300]] as const)
      expect(ownKimiLogin(login({ expires_in: expiresIn })).renewAt, String(expiresIn)).toBe((NOW_SEC + 900 - threshold + 2) * 1000);
  });

  it('стёртый вход — missing, битый и без срока — unsupported; значения в ошибку не попадают', () => {
    expect(problem(login())).toBe('ok');
    for (const extra of [{ access_token: '' }, { refresh_token: '' }, { access_token: undefined }]) expect(problem(login(extra))).toBe('missing');
    for (const text of ['', 'null', '[]', '"fake"', '{"access_token": "fake', login({ expires_at: 0 }), login({ expires_at: 'fake' })]) expect(problem(text)).toBe('unsupported');
  });

  const CN = 'credentials/kimi-code.json';
  const AI = 'credentials/kimi-code-env-0e4f99c69cc27850.json';
  const accountProblem = (region: string | undefined, files: string[]) => {
    try { return ownKimiAccount({ region }, {}, new Set(files)).file; } catch (error) { return (error as OwnLoginError).problem; }
  };

  it.each([
    ['входа два — по метке', 'global', [CN, AI], AI], ['входа два — по метке', 'mainland-cn\n', [CN, AI], CN],
    ['вход один — он, хотя метка указывает на другую службу', 'global', [CN], CN], ['вход один — он, хотя метка указывает на другую службу', 'mainland-cn', [AI], AI],
    ['вход один, метки нет', undefined, [CN], CN], ['вход один, метки нет', undefined, [AI], AI], ['вход один, метка незнакома', 'mars', [AI], AI],
    ['входа два, метки нет — отказ', undefined, [CN, AI], 'ambiguous'], ['входа два, метка незнакома — отказ', 'mars', [CN, AI], 'ambiguous'], ['входа два, метка пустая — отказ', '', [CN, AI], 'ambiguous'],
    ['входов нет', undefined, [], 'missing'], ['входов нет', 'global', [], 'missing'],
  ] as const)('служба: %s (%s, %j → %s)', (_name, region, files, expected) => {
    expect(accountProblem(region, [...files])).toBe(expected);
  });

  it('домены и файлы по службе; свой адрес — отказ; device_id — секрет', () => {
    expect(ownKimiAccount({}, {}, new Set([CN]))).toEqual({
      file: 'credentials/kimi-code.json', links: ['credentials', 'oauth'], files: [{ to: 'region', text: 'mainland-cn\n' }], secrets: [], domains: ['api.kimi.com'], signIn: 'auth.kimi.com',
    });
    expect(ownKimiAccount({ region: 'mainland-cn\n', device_id: 'fake-device\n' }, {}, new Set([AI]))).toEqual({
      file: 'credentials/kimi-code-env-0e4f99c69cc27850.json', links: ['credentials', 'oauth'],
      files: [{ to: 'region', text: 'global\n' }, { to: 'device_id', text: 'fake-device' }], secrets: ['fake-device'], domains: ['api.kimi.ai'], signIn: 'auth.kimi.ai',
    });
    for (const name of ['KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST', 'KIMI_OAUTH_HOST']) {
      expect(() => ownKimiAccount({}, { [name]: 'https://example.invalid' }, new Set([CN])), name).toThrow(OwnLoginError);
      expect(() => ownKimiAccount({}, { [name]: '' }, new Set([CN])), name).not.toThrow();
    }
  });
});

describe('засев и окружение Kimi (12.8)', () => {
  it('config.toml: телеметрия, навыки, фоновые задачи и слежение выключены; инструментов вопроса, подагентов и веба нет', () => {
    const seed = kimiOwnAdapter.seed!({ home: '/h', state: '/a/state', mcp: '{}' } as never);
    expect(seed.files.map(file => file.to)).toEqual(['kimi/config.toml', 'kimi/mcp.json']);
    const config = parse(seed.files[0]!.text) as Record<string, unknown> & { tools: { disabled: string[] } };
    expect(config).toMatchObject({
      telemetry: false, builtin_product_skills: false, merge_all_available_skills: false, watch: { enabled: false },
      task: { keep_alive_on_exit: false, bash_auto_background_on_timeout: false, print_background_mode: 'exit' },
    });
    expect(config.tools.disabled).toEqual(expect.arrayContaining(['AskUserQuestion', 'Agent', 'AgentSwarm', 'CronCreate', 'WebSearch', 'FetchURL', 'Skill']));
    for (const name of ['Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob']) expect(config.tools.disabled).not.toContain(name);
    expect(kimiOwnAdapter.seed!({ home: '/h', state: '/a/state' } as never).files.map(file => file.to)).toEqual(['kimi/config.toml']);
  });

  it('дом CLI — в state; из дома человека читается только папка программы', () => {
    expect(kimiOwnAdapter.env({ state: '/a/state', home: '/a/state/home' })).toMatchObject({ KIMI_CODE_HOME: '/a/state/kimi', KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_DISABLE_TELEMETRY: '1', KIMI_CODE_WATCH: '0' });
    expect(kimiOwnAdapter.readAllow('/h')).toEqual([path.join('/h', '.kimi-code', 'bin')]);
    expect(kimiOwnAdapter.args).not.toContain('--auto');
    expect(kimiOwnAdapter.args).not.toContain('--yolo');
  });
});
