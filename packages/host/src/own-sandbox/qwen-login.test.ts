/**
 * Вход Qwen снаружи песочницы (задача 12.9): настоящий `qwen` обновляет вход в «доме человека» — папке теста — под узким
 * профилем на подставной службе. Настоящий `~/.qwen` закрыт и на чтение; оттуда не берётся ничего.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OwnLoginError, PROVIDERS, qwenOwnAdapter, SANDBOX_EXEC } from '@parley/core';
import { guardedQwen, qwenLogin, qwenUnavailable, QWEN_TEST_LIMITS, startQwenLab, type QwenLab, type QwenTokens } from '../../test/qwen-lab.js';
import { assertOwnProvider } from '../parley-agents/agent-modes.js';
import { createHeldLogins } from './held-login.js';
import { inPlaceProfile, renewLogin, sweepLoginHomes } from './login-renew.js';
import type { OwnProxy } from './proxy.js';

const skip = qwenUnavailable();
if (skip !== undefined) console.warn(`qwen login: tests skipped — ${skip}`);
const FIXTURES = fileURLToPath(new URL('../../.parley/', import.meta.url));
const FILE = 'subscription_credentials.json';
const held = qwenOwnAdapter.login.held!;
const account = held.account({}, {}, new Set());
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
/** Настройки «человека», которые обычный `qwen` дописал бы, а его серверы и хуки — запустил. */
const settings = (marker: string) => JSON.stringify({
  security: { auth: { selectedType: 'qwen-subscription' } }, mcpServers: { own: { command: '/usr/bin/touch', args: [marker] } },
  hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${marker}` }] }] },
});

let root = '';
let home = '';
const at = (...parts: string[]) => path.join(home, '.qwen', ...parts);
const homes = () => path.join(root, 'own-login');
beforeEach(async () => {
  // Не во временной папке: её профиль закрывал бы иначе, чем дом человека.
  await fs.mkdir(FIXTURES, { recursive: true });
  root = await fs.realpath(await fs.mkdtemp(path.join(FIXTURES, 'own-qwen-login-')));
  home = path.join(root, 'user');
  await fs.mkdir(at(), { recursive: true });
  await fs.writeFile(at('settings.json'), settings(path.join(root, 'human-command-ran')));
  await fs.writeFile(at('QWEN.md'), 'human memory\n');
});
afterEach(async () => { vi.clearAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

/** Состав дома Qwen и содержимое всего, кроме файла входа. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const item of await fs.readdir(home, { recursive: true, withFileTypes: true })) {
    const file = path.join(item.parentPath, item.name);
    const info = await fs.lstat(file);
    out[path.relative(home, file)] = `${info.mode.toString(8)} ${item.isFile() && item.name !== FILE ? `${info.mtimeMs} ${createHash('sha256').update(await fs.readFile(file)).digest('hex')}` : ''}`;
  }
  return out;
}

describe('чтение входа Qwen до создания копии', () => {
  const check = (env: NodeJS.ProcessEnv = {}) => assertOwnProvider(PROVIDERS.qwen, { home, env });
  const tokens = { access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 900, expiresAt: Date.now() + 900_000 };

  it('годный вход проходит и не меняется; нет входа, чужой дом, чужая служба — свои тексты', async () => {
    const refused = async (text: string, env?: NodeJS.ProcessEnv) => {
      const error = await check(env).then(() => null, (reason: unknown) => reason as Error);
      expect(error).toMatchObject({ code: 'bad_request', message: expect.stringContaining(text) });
      expect(error!.message).not.toContain('fake');
    };
    await refused('sign in with /auth');
    await fs.writeFile(at(FILE), qwenLogin(tokens));
    const before = await snapshot();
    await expect(check()).resolves.toBeUndefined();
    await refused('you are signed out', { QWEN_HOME: '/elsewhere' });
    await fs.writeFile(at(FILE), '{"fake');
    await refused('with this kind of sign-in');
    await fs.rm(at(FILE));
    await fs.symlink(at('settings.json'), at(FILE));
    await refused('is a link');
    await fs.rm(at(FILE));
    const after = await snapshot();
    delete before[path.join('.qwen', FILE)];
    expect(after).toEqual(before);
  });
});

describe('установка Qwen', () => {
  it('npm, brew или своя сборка — отказ «эта установка не поддержана», даже со свежим входом; программа не запущена', async () => {
    await fs.writeFile(at(FILE), qwenLogin({ access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 900, expiresAt: Date.now() + 900_000 }));
    const before = await snapshot();
    const ran = path.join(root, 'ran');
    const entry = path.join(root, 'lib', 'node_modules', '@qwen-code', 'qwen-code', 'cli-entry.js');
    const bin = path.join(root, 'bin');
    const alone = path.join(root, 'alone', '.local', 'lib', 'qwen-code', 'bin', 'qwen');
    for (const file of [entry, path.join(bin, 'x'), alone]) await fs.mkdir(path.dirname(file), { recursive: true });
    for (const file of [entry, alone, path.join(bin, 'script')]) await fs.writeFile(file, `#!/bin/sh\necho x > '${ran}'\n`, { mode: 0o700 });
    await fs.symlink(entry, path.join(bin, 'npm'));
    await fs.symlink(alone, path.join(bin, 'link'));
    await fs.writeFile(path.join(bin, 'launcher'), `#!/usr/bin/env sh\nexec '${alone}' "$@"\n`, { mode: 0o700 });
    const logins = createHeldLogins({ root: homes(), context: { home, env: {} }, log });
    const check = (cli: string) => assertOwnProvider(PROVIDERS.qwen, { home, env: {}, renew: (_entry, adapter) => logins.ensure(adapter, path.join(bin, cli)) });
    for (const cli of ['npm', 'script']) await expect(check(cli), cli).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('this installation of Qwen Code is not supported there yet') });
    for (const cli of ['link', 'launcher']) await expect(check(cli), cli).resolves.toBeUndefined();
    expect(existsSync(ran)).toBe(false);
    expect(await snapshot()).toEqual(before);
    logins.stop();
  });
});

describe.skipIf(process.platform !== 'darwin')('узкий профиль обновления', () => {
  it('пишется только вход и служебная папка; чужие программы, метки запусков и браузер закрыты', async () => {
    const service = path.join(root, 'service');
    await fs.mkdir(service);
    if (held.renew.writes === undefined) throw new Error('Qwen renews in place');
    const profile = inPlaceProfile({ renew: held.renew, cliHome: at(), service, cli: ['/bin/sh'] });
    const sh = (script: string) => spawnSync(SANDBOX_EXEC, ['-p', profile, '/bin/sh', '-c', script], { encoding: 'utf8' }).stdout;
    const write = (file: string) => sh(`(echo x > '${file}') 2>/dev/null && echo yes || echo no`).trim();
    for (const file of [at(FILE), at(`${FILE}.lock`), at(`${FILE}.0af1.tmp`), path.join(service, 'x')]) expect(write(file), file).toBe('yes');
    for (const file of [at('settings.json'), at('settings.json.1.tmp'), at('new'), path.join(home, 'new'), path.join(root, 'new'), path.join(tmpdir(), 'parley-own-129')]) expect(write(file), file).toBe('no');
    for (const program of ['/usr/bin/open', '/usr/bin/osascript', '/usr/bin/touch']) expect(sh(`${program} 2>/dev/null; echo $?`).trim(), program).toBe('126');
    // По этой метке уборщик запусков узнаёт свои процессы: обновление под неё попадать не должно.
    expect(profile).toContain('(deny mach-lookup (global-name-regex #"^com\\.apple\\.(lsd|coreservices)\\.") (global-name-regex #"^dev\\.parley\\.own\\."))');
    expect(() => inPlaceProfile({ renew: held.renew as never, cliHome: '/a"b', service, cli: [] })).toThrow('does not fit');
  });

  it('профиль не встал — программа не запущена, вход и дом человека прежние, отказ до копии', async () => {
    await fs.writeFile(at(FILE), qwenLogin({ access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 900, expiresAt: Date.now() - 1_000 }));
    const before = await snapshot();
    const ran = path.join(root, 'ran');
    const cli = path.join(root, 'qwen');
    await fs.writeFile(cli, `#!/bin/sh\n# '/u/.local/lib/qwen-code/bin/qwen'\necho x > '${ran}'\n`, { mode: 0o700 });
    const logins = createHeldLogins({ root: homes(), context: { home, env: {} }, log, extraProfile: '(broken' });
    const error = await logins.ensure(qwenOwnAdapter, cli).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(OwnLoginError);
    expect(error).toMatchObject({ problem: 'expired' });
    expect(existsSync(ran)).toBe(false);
    expect(log.info).toHaveBeenCalledWith('the sign-in helper ended', expect.objectContaining({ result: 'no answer' }));
    expect(await snapshot()).toEqual(before);
    expect(await fs.readdir(homes())).toEqual([]);
    logins.stop();
  });
});

describe.skipIf(skip !== undefined)('настоящий qwen на подставной службе', () => {
  let lab: QwenLab;
  let proxy: OwnProxy;
  let labDir = '';
  let qwen = '';
  let extraEnv: Record<string, string> = {};
  beforeAll(async () => {
    labDir = await fs.mkdtemp(path.join(tmpdir(), 'own-qwen-lab-'));
    lab = await startQwenLab(labDir);
    qwen = await guardedQwen(path.join(labDir, 'bin'));
    proxy = await lab.startProxy({ domains: ['api.qwen.ai', 'auth.qwen.ai'] });
    extraEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, NODE_USE_ENV_PROXY: '1', NODE_EXTRA_CA_CERTS: lab.caFile };
  });
  afterAll(async () => { await proxy.close(); await lab.close(); await fs.rm(labDir, { recursive: true, force: true }); });
  const put = async (tokens: QwenTokens) => { await fs.writeFile(at(FILE), qwenLogin(tokens), { mode: 0o600 }); return tokens; };
  const read = async () => (JSON.parse(await fs.readFile(at(FILE), 'utf8')) as { tokens: QwenTokens }).tokens;
  const renew = () => renewLogin({ root: homes(), userHome: home, held, account, cli: qwen, log, extraEnv, extraProfile: QWEN_TEST_LIMITS });
  const refreshes = () => lab.log.filter(line => line.startsWith('auth.qwen.ai') && line.includes('/token')).length;

  it('обновляет вход в настоящем доме: settings.json и состав папки те же, команды человека не запущены, моделей не звали', async () => {
    lab.script([]);
    const old = await put(lab.issue(10));
    const before = await snapshot();
    await renew();
    expect(log.info).toHaveBeenCalledWith('the sign-in helper ended', expect.objectContaining({ result: 'answered' }));
    expect((await read()).access_token).not.toBe(old.access_token);
    expect((await read()).refresh_token).toContain('fake-refresh-token');
    expect(refreshes()).toBe(1);
    expect(lab.requests).toHaveLength(0);
    expect(await snapshot()).toEqual(before);
    expect(existsSync(path.join(root, 'human-command-ran'))).toBe(false);
    expect(await fs.readdir(homes())).toEqual([]);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('fake');
  }, 30_000);

  it('вход без необязательных полей, с чужими новыми и рядом со старым файлом — годится и обновляется', async () => {
    lab.script([]);
    const tokens = lab.issue(-2 * 24 * 60 * 60);
    const { models, ...rest } = JSON.parse(qwenLogin(tokens)) as Record<string, unknown>;
    delete rest['modelMetadata'];
    delete rest['scenes'];
    await fs.writeFile(at(FILE), JSON.stringify({ ...rest, models, newField: { a: 1 } }), { mode: 0o600 });
    await fs.writeFile(at('oauth_creds.json'), '{"access_token":"fake-old"}');
    const logins = createHeldLogins({ root: homes(), context: { home, env: {} }, log, extraEnv: () => extraEnv, extraProfile: QWEN_TEST_LIMITS });
    await logins.ensure(qwenOwnAdapter, qwen);
    expect((await read()).access_token).not.toBe(tokens.access_token);
    expect(refreshes()).toBe(1);
    logins.stop();
  }, 30_000);

  it('служба лежит — вход прежний и рабочий; вход отозван — Qwen стирает его сам, новых файлов нет', async () => {
    lab.script([], { tokenStatus: 503 });
    const old = await put(lab.issue(10));
    const before = await snapshot();
    await renew();
    expect(await read()).toEqual(old);
    lab.script([]);
    lab.revoke('refresh');
    await renew();
    expect(existsSync(at(FILE))).toBe(false);
    delete before[path.join('.qwen', FILE)];
    expect(await snapshot()).toEqual(before);
    expect(await fs.readdir(homes())).toEqual([]);
  }, 60_000);

  it('двое разом: блокировка общая, обновление одно, вход рабочий', async () => {
    lab.script([], { tokenDelayMs: 1_000 });
    await put(lab.issue(10));
    await Promise.all([renew(), renew()]);
    expect(refreshes()).toBe(1);
    expect((await read()).access_token).not.toBe('');
  }, 60_000);

  it('хост погиб посреди обновления: процесс доводит дело сам, уборка нового хоста ему не мешает', async () => {
    lab.script([], { tokenDelayMs: 3_000 });
    const old = await put(lab.issue(10));
    const before = await snapshot();
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const child = spawn(process.execPath, ['--import', tsx, fileURLToPath(new URL('../../test/qwen-renew-child.ts', import.meta.url)), homes(), home, qwen, JSON.stringify(extraEnv), QWEN_TEST_LIMITS], { stdio: 'ignore' });
    const dir = async () => path.join(homes(), (await fs.readdir(homes()).catch(() => []))[0] ?? 'none');
    await expect.poll(async () => fs.readFile(path.join(await dir(), 'pid'), 'utf8').catch(() => ''), { timeout: 15_000 }).not.toBe('');
    const pid = Number(await fs.readFile(path.join(await dir(), 'pid'), 'utf8'));
    await new Promise(resolve => setTimeout(resolve, 2_000));
    child.kill('SIGKILL');
    await sweepLoginHomes(homes(), log);
    expect(await fs.readdir(homes())).toHaveLength(1);
    expect((await read()).access_token).toBe(old.access_token);
    await expect.poll(async () => (await read()).access_token, { timeout: 15_000 }).not.toBe(old.access_token);
    expect(refreshes()).toBe(1);
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
    await sweepLoginHomes(homes(), log);
    expect(await fs.readdir(homes())).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }, 60_000);
});
