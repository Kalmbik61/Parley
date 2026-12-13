/** Чтение входа Codex для запуска `own` (задача 12.7): строго, только на чтение, отказ до копии. Вход — выдуманный, дом — папка теста. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROVIDERS } from '@parley/core';
import { fakeCodexLogin } from '../../test/codex-lab.js';
import { assertOwnProvider } from '../parley-agents/agent-modes.js';
import { OWN_LOGIN_FILE_MAX } from './login.js';

describe('вход Codex до создания копии', () => {
  let home = '';
  let file = '';
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(tmpdir(), 'own-login-'));
    file = path.join(home, '.codex', 'auth.json');
    await fs.mkdir(path.dirname(file));
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));
  const check = (env: NodeJS.ProcessEnv = {}) => assertOwnProvider(PROVIDERS.codex, { home, env });
  const refused = async (text: string, env?: NodeJS.ProcessEnv) => {
    const error = await check(env).then(() => null, (reason: unknown) => reason as Error);
    expect(error).toMatchObject({ code: 'bad_request', message: expect.stringContaining(text) });
    expect(error!.message).not.toContain('fake');
  };

  it('годный вход проходит, файл не меняется', async () => {
    await fs.writeFile(file, fakeCodexLogin());
    const hash = async () => createHash('sha256').update(await fs.readFile(file)).digest('hex');
    const before = await hash();
    await expect(check()).resolves.toBeUndefined();
    expect(await hash()).toBe(before);
    expect(await fs.readdir(path.dirname(file))).toEqual(['auth.json']);
  });

  it('нет файла — отказ с подсказкой; истекает или истёк — «войдите», ключ API и битый файл — другой вид входа', async () => {
    await refused('no sign-in file');
    for (const left of [-60, 74 * 60]) {
      await fs.writeFile(file, fakeCodexLogin(left));
      await refused('expires before a run');
    }
    for (const text of [JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fake-key' }), '{"tokens": "fake']) {
      await fs.writeFile(file, text);
      await refused('with this kind of sign-in');
    }
  });

  it('ссылка, второе имя, ссылка в пути, папка, канал и слишком большой файл — отказ без чтения', async () => {
    const real = path.join(home, 'real.json');
    await fs.writeFile(real, fakeCodexLogin());
    const unsafe = async () => { await refused('is a link, has a second name'); await fs.rm(file, { recursive: true, force: true }); };
    await fs.symlink(real, file); await unsafe();
    await fs.link(real, file); await unsafe();
    await fs.mkdir(file); await unsafe();
    await fs.writeFile(file, 'x'.repeat(OWN_LOGIN_FILE_MAX + 1)); await unsafe();
    await fs.rm(path.dirname(file), { recursive: true });
    await fs.mkdir(path.join(home, 'moved'));
    await fs.copyFile(real, path.join(home, 'moved', 'auth.json'));
    await fs.symlink(path.join(home, 'moved'), path.dirname(file));
    await refused('is a link, has a second name');
  });

  it('CODEX_HOME человека в другом месте — отказ; в обычном — годится', async () => {
    await fs.writeFile(file, fakeCodexLogin());
    await refused('no sign-in file', { CODEX_HOME: path.join(home, 'elsewhere') });
    await expect(check({ CODEX_HOME: path.dirname(file) })).resolves.toBeUndefined();
  });
});
