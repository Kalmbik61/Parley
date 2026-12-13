/**
 * Вход Kimi снаружи песочницы (задача 12.8): строгое чтение, служебный дом и настоящий `kimi login` на подставной службе.
 * Дом человека — папка теста; настоящий `~/.kimi-code` не читается, оттуда запускается только программа.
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
import { kimiOwnAdapter, ownKimiAccount, PROVIDERS } from '@parley/core';
import { guardedKimi, kimiUnavailable, startKimiLab, type KimiLab, type KimiToken } from '../../test/kimi-lab.js';
import { assertOwnProvider } from '../parley-agents/agent-modes.js';
import type { OwnProxy } from './proxy.js';
import { OWN_LOGIN_FILE_MAX } from './login.js';
import { createHeldLogins } from './held-login.js';
import { LOGIN_HOME_GRACE_MS, removeLoginHome, renewLogin, sweepLoginHomes } from './login-renew.js';

const skip = kimiUnavailable();
if (skip !== undefined) console.warn(`kimi login: tests skipped — ${skip}`);
const hash = async (file: string) => createHash('sha256').update(await fs.readFile(file)).digest('hex');
const fresh = (): KimiToken => ({ access_token: 'fake-access-0123456789', refresh_token: 'fake-refresh-0123456789', expires_at: Math.floor(Date.now() / 1000) + 900, scope: 'x', token_type: 'Bearer', expires_in: 900 });

let root = '';
let home = '';
const at = (...parts: string[]) => path.join(home, '.kimi-code', ...parts);
const login = () => at('credentials', 'kimi-code.json');
const otherLogin = () => at('credentials', 'kimi-code-env-0e4f99c69cc27850.json');
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'own-kimi-login-')));
  home = path.join(root, 'user');
  for (const folder of ['credentials/mcp', 'oauth']) await fs.mkdir(at(folder), { recursive: true });
  await fs.writeFile(at('oauth', 'kimi-code'), '');
  await fs.writeFile(at('credentials', 'mcp', 'other.json'), 'fake-mcp');
  await fs.writeFile(at('config.toml'), 'default_model = "fixture-human-model"\n');
  // Без метки обычный `kimi` (тесты рядом со служебным) угадывал бы службу по часовому поясу.
  await fs.writeFile(at('region'), 'mainland-cn');
  await fs.writeFile(login(), JSON.stringify(fresh()));
});
afterEach(async () => { vi.clearAllMocks(); await fs.rm(root, { recursive: true, force: true }); });
/** Имена и содержимое всего дома человека. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const item of await fs.readdir(home, { recursive: true, withFileTypes: true })) {
    const file = path.join(item.parentPath, item.name);
    out[path.relative(home, file)] = item.isFile() ? await hash(file) : item.isDirectory() ? 'folder' : 'other';
  }
  return out;
}

describe('чтение входа Kimi до создания копии', () => {
  const check = (env: NodeJS.ProcessEnv = {}) => assertOwnProvider(PROVIDERS.kimi, { home, env });
  const refused = async (text: string, env?: NodeJS.ProcessEnv) => {
    const error = await check(env).then(() => null, (reason: unknown) => reason as Error);
    expect(error).toMatchObject({ code: 'bad_request', message: expect.stringContaining(text) });
    expect(error!.message).not.toContain('fake');
    expect(error!.message).not.toContain('ChatGPT');
  };

  it('годный вход проходит, ни один файл не меняется', async () => {
    const before = await snapshot();
    await expect(check()).resolves.toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });

  it('единственный вход годится при любой метке; входа два — по метке, без неё отказ; стёртый вход вторым не считается', async () => {
    const erased = JSON.stringify({ ...fresh(), access_token: '', refresh_token: '' });
    for (const marker of [null, 'mars', 'global', 'mainland-cn']) {
      await fs.rm(at('region'), { force: true });
      if (marker !== null) await fs.writeFile(at('region'), marker);
      await fs.rm(otherLogin(), { force: true });
      await expect(check(), String(marker)).resolves.toBeUndefined();
      await fs.writeFile(otherLogin(), erased);
      await expect(check(), String(marker)).resolves.toBeUndefined();
      await fs.writeFile(otherLogin(), JSON.stringify(fresh()));
      if (marker === 'global' || marker === 'mainland-cn') await expect(check(), marker).resolves.toBeUndefined();
      else await refused('there are two sign-ins');
    }
    // Битый второй файл — всё же вход: молча взять другой нельзя.
    await fs.writeFile(otherLogin(), '{"access_token": "fake');
    await fs.writeFile(at('region'), 'global');
    await refused('with this kind of sign-in');
  });

  it('нет файла, стёртый вход, перенесённый дом — «вход не выполнен»', async () => {
    await refused('you are signed out', { KIMI_CODE_HOME: '/elsewhere' });
    await expect(check({ KIMI_CODE_HOME: at() })).resolves.toBeUndefined();
    await fs.writeFile(login(), JSON.stringify({ ...fresh(), access_token: '', refresh_token: '' }));
    await refused('you are signed out');
    await fs.rm(login());
    await refused('you are signed out');
  });

  it('свой адрес и битый файл — другой вид входа', async () => {
    for (const name of ['KIMI_CODE_BASE_URL', 'KIMI_CODE_OAUTH_HOST', 'KIMI_OAUTH_HOST']) await refused('without an address of your own', { [name]: 'https://example.invalid' });
    for (const text of ['', '[]', 'null', '{"access_token": "fake', JSON.stringify({ ...fresh(), expires_at: 'soon' })]) {
      await fs.writeFile(login(), text);
      await refused('with this kind of sign-in');
    }
  });

  it('ссылка, второе имя, ссылка в пути, папка и большой файл — отказ; у region и device_id — так же', async () => {
    for (const [name, text] of [['credentials/kimi-code.json', JSON.stringify(fresh())], ['region', 'mainland-cn'], ['device_id', 'fake-device']] as const) {
      const file = at(name);
      const real = path.join(home, 'real.txt');
      await fs.writeFile(real, text);
      const unsafe = async () => { await refused('is a link, has a second name'); await fs.rm(file, { recursive: true, force: true }); };
      await fs.rm(file, { force: true });
      await fs.symlink(real, file); await unsafe();
      await fs.link(real, file); await unsafe();
      await fs.mkdir(file); await unsafe();
      await fs.writeFile(file, 'x'.repeat(OWN_LOGIN_FILE_MAX + 1)); await unsafe();
      await fs.writeFile(file, text);
      await expect(check(), name).resolves.toBeUndefined();
      await fs.rm(real);
    }
    await fs.rename(at('credentials'), path.join(home, 'moved'));
    await fs.symlink(path.join(home, 'moved'), at('credentials'));
    await refused('is a link, has a second name');
  });

  it('посреди запуска человек вошёл в другую службу — чужой токен запуску не отдаётся', async () => {
    const logins = createHeldLogins({ root: path.join(root, 'own-login'), context: { home, env: {} }, log, pollMs: 20 });
    const got: string[] = [];
    const held = await logins.hold(kimiOwnAdapter, '/usr/bin/false', async next => { got.push(next.text); });
    await fs.writeFile(otherLogin(), JSON.stringify({ ...fresh(), access_token: 'fake-other-account' }));
    await fs.writeFile(at('region'), 'global');
    await expect.poll(() => log.warn.mock.calls.length).toBe(1);
    expect(got).toEqual([]);
    held.release();
    logins.stop();
  });
});

describe('служебный дом', () => {
  const homes = () => path.join(root, 'own-login');
  /** Служебный дом как у `renewLogin`, со ссылками на папки человека. */
  async function leftover(options: { pid?: number } = {}): Promise<string> {
    const dir = path.join(homes(), 'run-old');
    await fs.mkdir(path.join(dir, 'home'), { recursive: true });
    await fs.writeFile(path.join(dir, 'links'), JSON.stringify(['credentials', 'oauth']));
    for (const name of ['credentials', 'oauth']) await fs.symlink(at(name), path.join(dir, 'home', name));
    if (options.pid !== undefined) await fs.writeFile(path.join(dir, 'pid'), String(options.pid));
    return dir;
  }
  const deadPid = () => spawnSync('/usr/bin/true').pid;

  it('обычная уборка и уборка остатков на старте снимают ссылки; файлы человека целы', async () => {
    const before = await snapshot();
    expect(await removeLoginHome(await leftover())).toBe(true);
    expect(await fs.readdir(homes())).toEqual([]);
    await leftover({ pid: deadPid() });
    await sweepLoginHomes(homes(), log);
    expect(await fs.readdir(homes())).toEqual([]);
    expect(await snapshot()).toEqual(before);
    await sweepLoginHomes(path.join(root, 'no-such-folder'), log);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('вместо ссылки оказалась папка — дом оставлен с предупреждением, файлы целы', async () => {
    const before = await snapshot();
    const dir = await leftover({ pid: deadPid() });
    await fs.unlink(path.join(dir, 'home', 'credentials'));
    await fs.mkdir(path.join(dir, 'home', 'credentials'));
    await fs.writeFile(path.join(dir, 'home', 'credentials', 'kimi-code.json'), 'fake-only-copy');
    await sweepLoginHomes(homes(), log);
    expect(await fs.readFile(path.join(dir, 'home', 'credentials', 'kimi-code.json'), 'utf8')).toBe('fake-only-copy');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(await snapshot()).toEqual(before);
  });

  it('живой служебный процесс и только что созданный дом уборка не трогает', async () => {
    const dir = await leftover({ pid: process.pid });
    await sweepLoginHomes(homes(), log);
    expect((await fs.readdir(dir)).sort()).toEqual(['home', 'links', 'pid']);
    await fs.rm(path.join(dir, 'pid'));
    await sweepLoginHomes(homes(), log);
    expect((await fs.readdir(dir)).sort()).toEqual(['home', 'links']);
    await sweepLoginHomes(homes(), log, Date.now() + LOGIN_HOME_GRACE_MS + 1_000);
    expect(await fs.readdir(homes())).toEqual([]);
  });

  it('окружение — только перечисленное, PATH пустой, рабочая папка пустая, права 0700; CLI не запустился — дом убран', async () => {
    const script = path.join(root, 'cli.sh');
    const seen = path.join(root, 'seen.txt');
    await fs.writeFile(script, `#!/bin/sh\n{ /usr/bin/env; echo "args=$*"; echo "cwd=$(/bin/ls -A)"; /usr/bin/stat -f '%Lp' "$HOME" "$HOME/.." ; } > '${seen}'\n`, { mode: 0o700 });
    process.env['FAKE_HOST_SECRET'] = 'fake-host-secret';
    const input = { root: homes(), userHome: home, held: kimiOwnAdapter.login.held!, account: ownKimiAccount({ device_id: 'fake-device' }, {}, new Set(['credentials/kimi-code.json'])), log };
    const before = await snapshot();
    await renewLogin({ ...input, cli: script });
    delete process.env['FAKE_HOST_SECRET'];
    const lines = (await fs.readFile(seen, 'utf8')).split('\n');
    expect(lines.filter(line => /^[A-Za-z_]+=/.test(line)).map(line => line.split('=')[0]).filter(name => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(name!)).sort())
      .toEqual(['HOME', 'KIMI_CODE_HOME', 'KIMI_CODE_NO_AUTO_UPDATE', 'KIMI_DISABLE_TELEMETRY', 'PATH', 'args', 'cwd'].sort());
    expect(lines).toEqual(expect.arrayContaining(['PATH=', 'args=login', 'cwd=', '700']));
    await renewLogin({ ...input, cli: path.join(root, 'missing') });
    expect(await fs.readdir(homes())).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('папка человека — ссылка: служебный запуск не начинается', async () => {
    await fs.rename(at('oauth'), path.join(home, 'oauth-moved'));
    await fs.symlink(path.join(home, 'oauth-moved'), at('oauth'));
    await expect(renewLogin({ root: homes(), userHome: home, held: kimiOwnAdapter.login.held!, account: ownKimiAccount({}, {}, new Set(['credentials/kimi-code.json'])), cli: '/usr/bin/true', log })).rejects.toThrow('oauth is not a folder');
    expect(await fs.readdir(homes())).toEqual([]);
  });
});

describe.skipIf(skip !== undefined)('настоящий kimi login на подставной службе', () => {
  let lab: KimiLab;
  let proxy: OwnProxy;
  let labDir = '';
  let KIMI = '';
  let extraEnv: Record<string, string> = {};
  beforeAll(async () => {
    labDir = await fs.mkdtemp(path.join(tmpdir(), 'own-kimi-lab-'));
    lab = await startKimiLab(labDir);
    KIMI = await guardedKimi(path.join(labDir, 'bin'));
    proxy = await lab.startProxy({ domains: ['api.kimi.com', 'auth.kimi.com', 'api.kimi.ai', 'auth.kimi.ai'] });
    extraEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`, NODE_USE_ENV_PROXY: '1', NODE_EXTRA_CA_CERTS: lab.caFile };
  });
  afterAll(async () => { await proxy.close(); await lab.close(); await fs.rm(labDir, { recursive: true, force: true }); });
  const homes = () => path.join(root, 'own-login');
  const put = async (token: KimiToken) => fs.writeFile(login(), JSON.stringify(token));
  const read = async () => JSON.parse(await fs.readFile(login(), 'utf8')) as KimiToken;
  const renew = () => renewLogin({ root: homes(), userHome: home, held: kimiOwnAdapter.login.held!, account: ownKimiAccount({}, {}, new Set(['credentials/kimi-code.json'])), cli: KIMI, log, extraEnv });
  const refreshes = () => lab.log.filter(line => line.includes('/oauth/token')).length;

  it('обновляет вход человека, всё прочее в его доме не меняется, дом убран', async () => {
    lab.script([]);
    await put(lab.issue(100));
    const before = await snapshot();
    await renew();
    const after = await snapshot();
    const name = path.join('.kimi-code', 'credentials', 'kimi-code.json');
    expect(after[name]).not.toBe(before[name]);
    expect({ ...after, [name]: '' }).toEqual({ ...before, [name]: '' });
    expect(refreshes()).toBe(1);
    expect((await read()).refresh_token).toContain('fake-refresh-token');
    expect(await fs.readdir(homes())).toEqual([]);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('fake');
  }, 30_000);

  it('старая метка другой службы в доме человека не мешает: обновлён единственный вход, kimi.ai; метка и прочее не тронуты', async () => {
    lab.script([]);
    const old = lab.issue(100);
    await fs.rm(login());
    await fs.writeFile(otherLogin(), JSON.stringify(old));
    // Пустой файл блокировки этой службы CLI заводит при входе.
    await fs.writeFile(at('oauth', 'kimi-code-env-0e4f99c69cc27850'), '');
    expect(await fs.readFile(at('region'), 'utf8')).toBe('mainland-cn');
    const before = await snapshot();
    const logins = createHeldLogins({ root: homes(), context: { home, env: {} }, log, extraEnv: () => extraEnv });
    await logins.ensure(kimiOwnAdapter, KIMI);
    logins.stop();
    const name = path.relative(home, otherLogin());
    const after = await snapshot();
    expect((JSON.parse(await fs.readFile(otherLogin(), 'utf8')) as KimiToken).access_token).not.toBe(old.access_token);
    expect({ ...after, [name]: '' }).toEqual({ ...before, [name]: '' });
    expect(refreshes()).toBe(1);
    expect([...new Set(lab.log.map(line => line.split(' ')[0]!.replace(/^(api|auth)\./, '')))]).toEqual(['kimi.ai']);
    expect(await fs.readdir(homes())).toEqual([]);
  }, 30_000);

  it('отозванный вход: браузер не открывается, процесс остановлен сразу; контроль — обычный запуск его открывает', async () => {
    lab.script([]);
    const bin = path.join(root, 'bin');
    const opened = path.join(root, 'opened.txt');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'open'), `#!/bin/sh\necho "$*" >> '${opened}'\n`, { mode: 0o700 });
    const revoked = async () => { await put(lab.issue(100)); lab.revoke('refresh'); };

    await revoked();
    const started = Date.now();
    const oldPath = process.env['PATH'];
    process.env['PATH'] = `${bin}:${oldPath}`;
    try { await renew(); } finally { process.env['PATH'] = oldPath; }
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(opened)).toBe(false);
    expect(log.info).toHaveBeenCalledWith('the sign-in helper ended', { result: 'the sign-in was refused' });
    expect(await fs.readdir(homes())).toEqual([]);

    await revoked();
    // Программы внутри рабочей папки CLI пропускает, поэтому она — в стороне. В `PATH` — только фикстурная папка, а
    // системный `open` закрыт и профилем обёртки.
    const plain = spawn(KIMI, ['login'], { cwd: home, stdio: 'ignore', env: { HOME: home, KIMI_CODE_HOME: at(), KIMI_CODE_NO_AUTO_UPDATE: '1', PATH: bin, ...extraEnv } });
    try { await expect.poll(() => existsSync(opened), { timeout: 10_000 }).toBe(true); } finally { plain.kill('SIGKILL'); }
  }, 40_000);

  it('обычный Kimi рядом: блокировка общая, обновление одно, вход остаётся рабочим у обоих', async () => {
    lab.script([], { tokenDelayMs: 1_000 });
    await put(lab.issue(100));
    const plain = spawn(KIMI, ['login'], { cwd: root, stdio: 'ignore', env: { HOME: home, KIMI_CODE_HOME: at(), KIMI_CODE_NO_AUTO_UPDATE: '1', PATH: '', ...extraEnv } });
    const [, code] = await Promise.all([renew(), new Promise(resolve => plain.once('exit', resolve))]);
    expect(code).toBe(0);
    expect(refreshes()).toBe(1);
    expect((await read()).access_token).not.toBe('');
  }, 40_000);

  it('хост погиб посреди обновления: служебный процесс доводит дело сам, уборка нового хоста ему не мешает', async () => {
    lab.script([], { tokenDelayMs: 3_000 });
    const token = lab.issue(100);
    await put(token);
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const child = spawn(process.execPath, ['--import', tsx, fileURLToPath(new URL('../../test/kimi-renew-child.ts', import.meta.url)), homes(), home, KIMI, JSON.stringify(extraEnv)], { stdio: 'ignore' });
    const dir = async () => path.join(homes(), (await fs.readdir(homes()).catch(() => []))[0] ?? 'none');
    await expect.poll(async () => fs.readFile(path.join(await dir(), 'pid'), 'utf8').catch(() => ''), { timeout: 15_000 }).not.toBe('');
    const pid = Number(await fs.readFile(path.join(await dir(), 'pid'), 'utf8'));
    await new Promise(resolve => setTimeout(resolve, 1_500));
    child.kill('SIGKILL');
    await sweepLoginHomes(homes(), log);
    expect(await fs.readdir(homes())).toHaveLength(1);
    await expect.poll(async () => (await read()).access_token, { timeout: 15_000 }).not.toBe(token.access_token);
    expect((await read()).refresh_token).toContain('fake-refresh-token');
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
    const before = await snapshot();
    await sweepLoginHomes(homes(), log);
    expect(await fs.readdir(homes())).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }, 60_000);
});
