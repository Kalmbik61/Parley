import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { spawnPty } from './pty-process.js';
import type { ExitInfo } from './pty-process.js';

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('не дождались условия');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('spawnPty', () => {
  it('пробрасывает вывод и код завершения дочернего процесса', async () => {
    const proc = spawnPty(
      {
        command: process.execPath,
        args: ['-e', "process.stdout.write('привет\\r\\n'); process.exit(7);"],
        cwd: process.cwd(),
        env: process.env,
      },
      { cols: 80, rows: 24 },
    );

    let out = '';
    proc.onData((data) => {
      out += data;
    });
    const exit = await new Promise<ExitInfo>((resolve) => proc.onExit(resolve));

    expect(out).toContain('привет');
    expect(exit.exitCode).toBe(7);
  });

  it.runIf(process.platform === 'darwin')('завершившиеся процессы не оставляют занятых терминалов, а у живого терминал остаётся', async () => {
    // Терминалов на весь Mac 511: по одному потерянному за запуск хватало, чтобы через несколько дней не открылся ни один.
    // `-Fn` печатает по строке `f…` на дескриптор; код 1 — ни одного.
    const held = (): number => {
      try {
        return execFileSync('/usr/sbin/lsof', ['-a', '-p', String(process.pid), '-Ff', '/dev/ptmx'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).match(/^f/gm)?.length ?? 0;
      } catch {
        return 0;
      }
    };
    const launch = (command: string) => spawnPty({ command: '/bin/sh', args: ['-c', command], cwd: process.cwd(), env: process.env }, { cols: 80, rows: 24 });
    const before = held();
    const live = launch('read line; echo "got $line"');
    let out = '';
    live.onData((data) => { out += data; });
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => launch('exit 0').onExit(resolve));
    expect(held()).toBe(before + 1);
    const ended = new Promise((resolve) => live.onExit(resolve));
    live.write('it\r');
    await ended;
    expect(out).toContain('got it');
    expect(held()).toBe(before);
  });

  it('node-pty не назвал дескриптор терминала — ничего не закрываем, сессия работает', async () => {
    const real = await vi.importActual<typeof import('node-pty')>('node-pty');
    vi.resetModules();
    vi.doMock('node-pty', () => ({ ...real, spawn: (...args: Parameters<typeof real.spawn>) => Object.defineProperty(real.spawn(...args), 'fd', { value: undefined }) }));
    try {
      const fresh = await import('./pty-process.js');
      const proc = fresh.spawnPty({ command: '/bin/sh', args: ['-c', 'read line; echo "got $line"'], cwd: process.cwd(), env: process.env }, { cols: 80, rows: 24 });
      let out = '';
      proc.onData((data) => { out += data; });
      const ended = new Promise((resolve) => proc.onExit(resolve));
      proc.write('it\r');
      await ended;
      expect(out).toContain('got it');
    } finally {
      vi.doUnmock('node-pty');
      vi.resetModules();
    }
  });

  it('UTF-8, разрезанный по байтам между записями вывода, доходит целым', async () => {
    // «ёжик» в UTF-8 — 8 байт, каждая буква занимает 2 байта. mid=3 режет ровно
    // посередине второй буквы: без корректной пересборки на границе кусков
    // хост увидел бы U+FFFD вместо «ж».
    const word = 'ёжик';
    const bytes = Array.from(Buffer.from(word, 'utf8'));
    const mid = 3;
    const script = [
      `const bytes = Buffer.from(${JSON.stringify(bytes)});`,
      `process.stdout.write(bytes.subarray(0, ${mid}));`,
      `setTimeout(() => process.stdout.write(bytes.subarray(${mid})), 30);`,
    ].join('\n');

    const proc = spawnPty(
      { command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: process.env },
      { cols: 80, rows: 24 },
    );

    let out = '';
    proc.onData((data) => {
      out += data;
    });

    await waitFor(() => out.includes(word));
    expect(out).toContain(word);
    expect(out).not.toContain('�');

    proc.kill();
  });

  /**
   * Сессия `own` (`killGroup`): дочерний процесс агента в группе терминала, который не умирает от SIGHUP, не переживает
   * остановку. Контроль — тот же запуск без `killGroup`: ребёнок жив после выхода ведущего, значит проверка не слепая.
   */
  it.skipIf(process.platform === 'win32').each([
    [true, false], [false, true],
  ] as const)('killGroup %s: дочерний процесс, глухой к SIGHUP, после остановки жив — %s', async (killGroup, survives) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pty-group-'));
    const pidFile = path.join(dir, 'child.pid');
    const child = `process.on('SIGHUP', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const leader = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
    const proc = spawnPty(
      { command: process.execPath, args: ['-e', leader], cwd: dir, env: process.env, ...(killGroup ? { killGroup: true as const } : {}) },
      { cols: 80, rows: 24 },
    );
    let pid = 0;
    try {
      await waitFor(() => { void readFile(pidFile, 'utf8').then((text) => { pid = Number(text); }, () => {}); return pid > 0; });
      const exited = new Promise<ExitInfo>((resolve) => proc.onExit(resolve));
      proc.kill();
      await exited;
      const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
      if (survives) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(alive()).toBe(true);
      } else {
        await waitFor(() => !alive());
      }
    } finally {
      if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* уже нет */ }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
