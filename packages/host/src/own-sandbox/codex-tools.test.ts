/** Проверка ключа прямых инструментов Codex (задача 12.7): заглушка вместо CLI. */
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWN_CODEX_DIRECT_TOOLS } from '@parley/core';
import { createCodexToolsProbe } from './codex-tools.js';

describe.skipIf(process.platform === 'win32')('проверка ключа прямых инструментов', () => {
  let dir = '';
  const warn = vi.fn();
  beforeEach(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'codex-probe-test-'))); warn.mockReset(); });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));
  /** CLI-заглушка пишет, с чем её позвали, и выходит с кодом. */
  const cli = async (body: string, name = 'codex') => {
    const file = path.join(dir, name);
    await fs.writeFile(file, `#!/bin/sh\necho run >> "${dir}/runs.txt"\nprintf '%s\\n' "$@" > "${dir}/args.txt"\nenv > "${dir}/env.txt"\nls -A "$CODEX_HOME" > "${dir}/home.txt"\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const runs = async () => (await fs.readFile(path.join(dir, 'runs.txt'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  const env = { PATH: process.env.PATH, LANG: 'C', OPENAI_API_KEY: 'fake-key', CODEX_HOME: '/human/codex', HOME: '/human' };

  it('код 0 — да: пустой временный дом, окружение по списку, один запуск на бинарник и версию, папка убрана', async () => {
    const binary = await cli('exit 0');
    await fs.symlink(binary, path.join(dir, 'link'));
    const probe = createCodexToolsProbe({ warn, env });
    expect(await Promise.all([probe.direct(binary, '0.177.1'), probe.direct(path.join(dir, 'link'), '0.177.1')])).toEqual([true, true]);
    expect(await runs()).toBe(1);
    expect((await fs.readFile(path.join(dir, 'args.txt'), 'utf8')).trim().split('\n')).toEqual(['features', 'list', '-c', OWN_CODEX_DIRECT_TOOLS]);
    expect(await fs.readFile(path.join(dir, 'home.txt'), 'utf8')).toBe('');
    const seen = await fs.readFile(path.join(dir, 'env.txt'), 'utf8');
    for (const part of ['fake-key', '/human']) expect(seen).not.toContain(part);
    const home = /^CODEX_HOME=(.*)$/m.exec(seen)![1]!;
    expect(/^HOME=(.*)$/m.exec(seen)![1]).toBe(home);
    await expect(fs.stat(home)).rejects.toMatchObject({ code: 'ENOENT' });
    // Другая версия по тому же пути — новая проверка.
    expect(await probe.direct(binary, '0.178.0')).toBe(true);
    expect(await runs()).toBe(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('код не 0 — нет и строка предупреждения, ответ помнится', async () => {
    const probe = createCodexToolsProbe({ warn, env });
    const binary = await cli('exit 1');
    expect([await probe.direct(binary, '0.180.0'), await probe.direct(binary, '0.180.0')]).toEqual([false, false]);
    expect(await runs()).toBe(1);
    expect(warn.mock.calls[0]![0]).toContain('exit 1');
  });

  it('срок и нет бинарника — нет без исключения; такой ответ не помнится', async () => {
    const probe = createCodexToolsProbe({ warn, env, timeoutMs: 2_000 });
    const binary = await cli('exec /bin/sleep 30');
    expect(await probe.direct(binary, '1')).toBe(false);
    await cli('exit 0');
    expect(await probe.direct(binary, '1')).toBe(true);
    expect(await probe.direct(path.join(dir, 'missing'), null)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
