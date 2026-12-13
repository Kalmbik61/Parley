/** Писатель под профилем запуска (задача 12.9): настоящий `sandbox-exec`, папки теста — вне временной. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OwnSandbox } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBoxedWriter } from './boxed-write.js';

const FIXTURES = fileURLToPath(new URL('../../.parley/', import.meta.url));

describe.skipIf(process.platform !== 'darwin')('createBoxedWriter', () => {
  let root = '';
  let state = '';
  let sandbox: OwnSandbox;
  beforeEach(async () => {
    await fs.mkdir(FIXTURES, { recursive: true });
    root = await fs.realpath(await fs.mkdtemp(path.join(FIXTURES, 'boxed-')));
    state = path.join(root, 'state');
    await fs.mkdir(state);
    const profile = path.join(root, 'profile.sb');
    await fs.writeFile(profile, '(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "STATE")) (literal (param "TTY")))');
    sandbox = { state, argv: ['/usr/bin/env', '/usr/bin/sandbox-exec', '-f', profile, '-D', `STATE=${state}`, '/bin/sh', '-c', 'exec true'] } as unknown as OwnSandbox;
  });
  afterEach(() => fs.rm(root, { recursive: true, force: true }));
  const left = async () => (await fs.readdir(state)).filter(name => name.endsWith('.next'));

  it('пишет целиком с нужными правами; то же содержимое файл не трогает; временных файлов нет', async () => {
    const writer = createBoxedWriter(sandbox);
    const target = path.join(state, 'login');
    await writer.write({ target, text: 'one' });
    const first = await fs.stat(target);
    expect([await fs.readFile(target, 'utf8'), first.mode & 0o777]).toEqual(['one', 0o600]);
    await writer.write({ target, text: 'one' });
    expect((await fs.stat(target)).ino).toBe(first.ino);
    await Promise.all([writer.write({ target, text: 'two', mode: 0o644 }), writer.write({ target, text: 'three', mode: 0o644 })]);
    expect([await fs.readFile(target, 'utf8'), (await fs.stat(target)).mode & 0o777]).toEqual(['three', 0o644]);
    expect(await left()).toEqual([]);
  });

  it('ссылка на месте файла заменяется, ссылка на месте папки наружу не уводит', async () => {
    const writer = createBoxedWriter(sandbox);
    const victim = path.join(root, 'victim');
    await fs.mkdir(victim);
    await fs.writeFile(path.join(victim, 'login'), 'human');
    await fs.symlink(path.join(victim, 'login'), path.join(state, 'login'));
    await writer.write({ target: path.join(state, 'login'), text: 'token' });
    expect(await fs.readFile(path.join(victim, 'login'), 'utf8')).toBe('human');
    await fs.symlink(victim, path.join(state, 'home'));
    await expect(writer.write({ target: path.join(state, 'home', 'login'), text: 'token' })).rejects.toThrow('exit 1');
    await expect(writer.write({ target: path.join(state, 'home', 'new'), text: 'token' })).rejects.toThrow('exit 1');
    expect(await fs.readdir(victim)).toEqual(['login']);
    expect(await fs.readFile(path.join(victim, 'login'), 'utf8')).toBe('human');
  });

  it('канал на месте файла: запись оборвана по сроку вместе с группой, следующая идёт; после stop записей нет', async () => {
    const writer = createBoxedWriter(sandbox, 500);
    const pipe = path.join(state, 'pipe');
    execFileSync('/usr/bin/mkfifo', [pipe]);
    const started = Date.now();
    const stuck = writer.write({ target: pipe, text: 'token' }).then(() => 'written', (error: Error) => error.message);
    const next = writer.write({ target: path.join(state, 'login'), text: 'token' });
    expect(await stuck).toContain('timed out');
    await next;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(execFileSync('/bin/ps', ['-axo', 'command'], { encoding: 'utf8' })).not.toContain(pipe);
    writer.stop();
    await expect(writer.write({ target: path.join(state, 'late'), text: 'x' })).rejects.toThrow('the run is over');
  });
});
