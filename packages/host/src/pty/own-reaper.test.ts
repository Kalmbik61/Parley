import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownSandboxProfile, ownSandboxRunService, SANDBOX_EXEC, writeOwnSandboxProfile } from '@parley/core';
import { OWN_REAPER_PATH, ownReaperAvailable, reapOwnSandbox } from './own-reaper.js';
import { spawnPty } from './pty-process.js';
import type { ExitInfo } from './pty-process.js';

/** Фикстуры — внутри рабочей копии (`.parley/` в `.gitignore`): под профилем временные папки закрыты. */
const FIXTURES = fileURLToPath(new URL('../../.parley/', import.meta.url));
const SOURCE = fileURLToPath(new URL('../../native/own-reaper.c', import.meta.url));
const HOME = userInfo().homedir;

const cc = process.platform === 'darwin' && spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0;

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('не дождались условия');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid: number): void => { try { process.kill(pid, 'SIGKILL'); } catch { /* уже нет */ } };

describe('reapOwnSandbox: без помощника и с неверной меткой', () => {
  it('неверная метка — отказ без вызова помощника', async () => {
    for (const bad of ['', 'dev.parley.own.', 'dev.parley.own.a.b', 'dev.parley.own.-a', 'com.apple.x', `dev.parley.own.${'a'.repeat(65)}`]) {
      const result = await reapOwnSandbox(bad);
      expect(result.ok, bad).toBe(false);
      expect(!result.ok && result.error, bad).toMatch(/bad run service/);
    }
  });

  it('нет помощника — «недоступен» и отказ, а не исключение', async () => {
    const missing = path.join(FIXTURES, 'no-such-reaper');
    expect(ownReaperAvailable(missing)).toBe(false);
    const result = await reapOwnSandbox('dev.parley.own.a', missing);
    expect(result).toEqual({ ok: false, error: `own reaper not available at ${missing}` });
  });

  it('сбой добивания не роняет выход терминала: итог — в ExitInfo.reap', async () => {
    const proc = spawnPty(
      { command: process.execPath, args: ['-e', 'process.exit(3)'], cwd: process.cwd(), env: process.env, ownSandboxRunService: 'bad' },
      { cols: 80, rows: 24 },
    );
    const exit = await new Promise<ExitInfo>((resolve) => proc.onExit(resolve));
    expect(exit.exitCode).toBe(3);
    expect(exit.reap).toEqual({ ok: false, error: 'bad run service "bad"' });
  });
});

/**
 * Логика проходов на подставном списке процессов: тот же исходник, собранный с `-DOWN_REAPER_FAKE`, берёт процессы из
 * таблицы и никому не шлёт сигналов, а печатает их (`fake-stop`, `fake-cont`, `fake-kill`) и в конце — кто жив и
 * остался ли остановленным (`fake-left`). Переиспользование pid и fork настоящим процессом в нужный миг не
 * воспроизвести — здесь они подставлены.
 */
describe.skipIf(!cc)('own-reaper: подставной список процессов', () => {
  let dir = '';
  let fake = '';
  beforeAll(async () => {
    await mkdir(FIXTURES, { recursive: true });
    dir = await mkdtemp(path.join(FIXTURES, 'own-reaper-fake-'));
    fake = path.join(dir, 'reaper-fake');
    const built = spawnSync('cc', ['-O2', '-Wall', '-Wextra', '-Werror', '-DOWN_REAPER_FAKE', '-o', fake, SOURCE], { encoding: 'utf8' });
    expect(built.stderr).toBe('');
    expect(built.status).toBe(0);
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Строка таблицы: `pid start label flip next_start next_label immortal parent born stop_lag [waker]` (см. own-reaper.c). */
  async function run(rows: string[], label = 'dev.parley.own.a', deadlineMs = 5000) {
    const table = path.join(dir, 'table');
    await writeFile(table, `${rows.join('\n')}\n`);
    const r = spawnSync(fake, [label], { encoding: 'utf8', env: { OWN_REAPER_FAKE_TABLE: table, OWN_REAPER_FAKE_DEADLINE_MS: String(deadlineMs) } });
    const signals = (name: string) => [...r.stderr.matchAll(new RegExp(`^fake-${name} pid=(\\d+) start=(\\d+)`, 'gm'))].map((m) => `${m[1]}@${m[2]}`);
    const left = [...r.stderr.matchAll(/^fake-left pid=(\d+) start=(\d+) label=(\S+) stopped=(\d)/gm)].map((m) => `${m[1]}@${m[2]} ${m[3]}${m[4] === '1' ? ' stopped' : ''}`);
    const order = [...r.stderr.matchAll(/^fake-(stop|cont|kill) pid=(\d+)/gm)].map((m) => `${m[1]} ${m[2]}`);
    return { status: r.status, out: r.stdout.trim(), stops: signals('stop'), conts: signals('cont'), kills: signals('kill'), left, order };
  }

  it('убивает только членов своей метки; pid, сменивший владельца вокруг SIGSTOP или перед SIGKILL, не убит и не остановлен', async () => {
    const r = await run([
      '101 1000 dev.parley.own.a 0 0 - 0 0 0 0', // свой — убит
      '102 1000 dev.parley.own.b 0 0 - 0 0 0 0', // другой запуск
      '103 1000 - 0 0 - 0 0 0 0', // вне песочницы
      // Обращения к процессу: перебор — время (1), членство (2), SIGSTOP, сверка — время, членство, время (3–5); затем
      // проверка остановки (6), следующий перебор (7), перед SIGKILL — время, членство, время (8–10).
      // pid сменил владельца сразу после ответа «член»: SIGSTOP достался чужому — сверка ловит, SIGCONT, чужой не убит
      '104 2000 dev.parley.own.a 2 2500 - 0 0 0 0',
      // замороженный pid сменил владельца (свой убит кем-то ещё) к проверке остановки: из замороженных убран, чужой не тронут
      '106 4000 dev.parley.own.a 8 4500 - 0 0 0 0',
      // pid сменил владельца после SIGSTOP (новый — тоже свой): откат, в следующем проходе заморожен и убит
      '105 3000 dev.parley.own.a 3 3500 dev.parley.own.a 0 0 0 0',
    ]);
    expect(r.kills).toEqual(['101@1000', '105@3500']);
    expect(r.conts).toEqual(['105@3500', '104@2500']);
    expect(r.stops).toContain('104@2500');
    expect(r.left).toEqual(['102@1000 dev.parley.own.b', '103@1000 -', '104@2500 -', '106@4500 -']);
    expect(r.out).toMatch(/^killed=2 left=0 passes=\d+$/);
    expect(r.status).toBe(0);
  });

  it('pid сменил владельца ровно между проверкой остановки и SIGKILL: сверка перед SIGKILL его не убивает', async () => {
    const r = await run([
      '101 1000 dev.parley.own.a 0 0 - 0 0 0 0',
      // Обращения: перебор и сверка после SIGSTOP (1–5), проверка остановки (6), перебор (7), сверка перед SIGKILL (8).
      '106 4000 dev.parley.own.a 8 4500 - 0 0 0 0',
    ]);
    expect(r.stops).toEqual(['106@4000', '101@1000']);
    expect(r.kills).toEqual(['101@1000']);
    expect(r.left).toEqual(['106@4500 -']);
    expect(r.out).toMatch(/^killed=1 left=0 passes=\d+$/);
  });

  it('цепочка fork: замороженный член не рождает следующее поколение — убит один, потомков нет', async () => {
    const r = await run([
      '301 1000 dev.parley.own.a 0 0 - 0 0 0 0',
      // поколения цепочки: рождаются на 2-м и 3-м переборе, если родитель не остановлен (родитель тогда выходит)
      '302 1100 dev.parley.own.a 0 0 - 0 301 2 0',
      '303 1200 dev.parley.own.a 0 0 - 0 302 3 0',
    ]);
    expect(r.stops).toEqual(['301@1000']);
    expect(r.kills).toEqual(['301@1000']);
    expect(r.left).toEqual([]);
    expect(r.out).toMatch(/^killed=1 left=0 passes=\d+$/);
  });

  it('fork, начатый до SIGSTOP: потомок рождается, когда остановка вступает в силу, и ловится следующим проходом', async () => {
    const r = await run([
      '401 1000 dev.parley.own.a 0 0 - 0 0 0 8', // остановка вступает в силу через восемь обращений после сигнала
      '402 1100 dev.parley.own.a 0 0 - 0 401 -1 0', // fork в полёте
      '403 1200 dev.parley.own.a 0 0 - 0 402 9 0', // родился бы, если бы 402 не заморозили
      // Срок 60 с → порог добивания невставшего 120 мс: при 10 мс медленная машина убивает его раньше подставной остановки.
    ], 'dev.parley.own.a', 60_000);
    // Сначала все остановлены (и потомок, родившийся при остановке), только потом SIGKILL.
    expect(r.order).toEqual(['stop 401', 'stop 402', 'kill 401', 'kill 402']);
    expect(r.left).toEqual([]);
    expect(r.out).toMatch(/^killed=2 left=0 passes=\d+$/);
  });

  it('члены будят друг друга (SIGCONT): заморозка не наступает, но ждут её не до срока — SIGKILL получают оба', async () => {
    const r = await run([
      // 501 уже остановлен, когда 502 ещё работает и будит его; дальше они держат друг друга на ходу
      '501 1000 dev.parley.own.a 0 0 - 0 0 0 0 1',
      '502 1100 dev.parley.own.a 0 0 - 0 0 0 20 1',
      '503 1200 dev.parley.own.b 0 0 - 0 0 0 0 1', // другой запуск: не тронут
    ], 'dev.parley.own.a', 1000);
    expect(r.kills.sort()).toEqual(['501@1000', '502@1100']);
    expect(r.left).toEqual(['503@1200 dev.parley.own.b']);
    expect(r.out).toMatch(/^killed=2 left=0 passes=\d+$/);
    expect(r.status).toBe(0);
  });

  it('член будит сам себя и при каждом SIGKILL успевает fork: поколение убито, не дожидаясь окна заморозки', async () => {
    // 40 поколений: SIGSTOP на них не действует (SIGCONT себе профиль не запрещает), у каждого fork в полёте, когда
    // приходит SIGKILL. Срок 2000 мс, окно заморозки 100 мс: жди его каждое поколение — 4 с, больше срока.
    const rows = Array.from({ length: 40 }, (_, i) => `${601 + i} ${1000 + i} dev.parley.own.a 0 0 - 0 ${i === 0 ? 0 : 600 + i} ${i === 0 ? 0 : -1} 0 2`);
    const r = await run(rows, 'dev.parley.own.a', 2000);
    expect(r.left).toEqual([]);
    expect(r.kills).toHaveLength(40);
    expect(r.out).toMatch(/^killed=40 left=0 passes=\d+$/);
    expect(r.status).toBe(0);
  });

  it('член, переживший SIGKILL до срока, — остаток, код 1, и он остаётся остановленным', async () => {
    const r = await run(['201 1000 dev.parley.own.a 0 0 - 1 0 0 0'], 'dev.parley.own.a', 100);
    expect(r.out).toMatch(/^killed=1 left=1 passes=\d+$/);
    expect(r.left).toEqual(['201@1000 dev.parley.own.a stopped']);
    expect(r.conts).toEqual([]);
    expect(r.status).toBe(1);
  });

  it('аргументы проверяются: формат метки как в core', async () => {
    for (const args of [[], ['dev.parley.own.'], ['dev.parley.own.a.b'], ['dev.parley.own._a'], ['x'], [`dev.parley.own.${'a'.repeat(65)}`], ['dev.parley.own.a', 'extra']]) {
      const r = spawnSync(fake, args, { encoding: 'utf8', env: {} });
      expect(r.status, JSON.stringify(args)).toBe(2);
      expect(r.stderr).toMatch(/usage/);
    }
    expect(ownSandboxRunService('a'.repeat(64))).toBe(`dev.parley.own.${'a'.repeat(64)}`);
    const longest = await run([], `dev.parley.own.${'a'.repeat(64)}`);
    expect(longest.status).toBe(0);
  });
});

// --- Настоящая песочница ---

/** Как в тестах профиля (core): не macOS или процесс уже в чужой песочнице — пропуск с причиной. */
function sandboxUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)(deny file-write* (literal "/parley-nonexistent-probe"))', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec unavailable: ${(probe.stderr || String(probe.error)).trim()}`;
}
const unavailable = sandboxUnavailable();
if (unavailable !== undefined) console.warn(`own-reaper: sandbox tests skipped — ${unavailable}`);

/** Чужая широкая песочница: разрешено всё, в том числе любые mach-имена и LaunchServices. */
const BROAD = '(version 1)(allow default)(deny file-write* (subpath "/nonexistent"))';
/** Node внутри песочницы запускает отсоединённый `sleep 600` (своя сессия, ppid 1) и пишет его pid в `$1`. */
const DETACH = 'const c=require("child_process").spawn("/bin/sleep",["600"],{detached:true,stdio:"ignore"});c.unref();require("fs").writeFileSync(process.argv[1],String(c.pid))';

describe.skipIf(unavailable !== undefined)('own-reaper под настоящей песочницей (darwin)', () => {
  let root = '';
  const pids: number[] = [];
  beforeAll(async () => {
    await mkdir(FIXTURES, { recursive: true });
    root = await realpath(await mkdtemp(path.join(FIXTURES, 'own-reaper-test-')));
  });
  afterAll(async () => {
    for (const pid of pids) kill(pid);
    await rm(root, { recursive: true, force: true });
  });

  /** Профиль 12.1 для запуска `id`; CLI — `cli args`. */
  async function sandbox(id: string, cli: string, args: string[]) {
    const attempt = path.join(root, id);
    const copy = path.join(attempt, 'clone');
    const state = path.join(attempt, 'state');
    await mkdir(copy, { recursive: true });
    await mkdir(path.join(state, 'home'), { recursive: true });
    const sb = await ownSandboxProfile({
      attempt, copy, state, profileFile: path.join(attempt, 'profile.sb'), runService: ownSandboxRunService(id),
      hostPort: 4100, proxyPort: 4101, readAllow: [path.dirname(path.dirname(process.execPath))], readDeny: [], home: HOME, cli, args,
    });
    await writeOwnSandboxProfile(sb);
    const env = { PATH: '/usr/bin:/bin', HOME: path.join(sb.state, 'home'), TMPDIR: sb.copy, USER: userInfo().username };
    return { sb, env };
  }

  /** Отсоединённый `sleep 600` в песочнице запуска `id`: pid. */
  async function detachedSleep(id: string): Promise<number> {
    const pidFile = path.join(root, id, 'clone', 'sleep.pid');
    const { sb, env } = await sandbox(id, process.execPath, ['-e', DETACH, pidFile]);
    const r = spawnSync(sb.argv[0]!, sb.argv.slice(1), { cwd: sb.copy, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const pid = Number(await readFile(pidFile, 'utf8'));
    pids.push(pid);
    return pid;
  }

  it('помощник собран (`pnpm build`) и доступен', () => {
    expect(ownReaperAvailable(), `${OWN_REAPER_PATH}: run \`pnpm --filter @parley/host build\``).toBe(true);
  });

  it('по метке A убит отсоединённый процесс A; метка B, чужая широкая песочница и обычный процесс живы', async () => {
    const a = await detachedSleep('reap-a');
    const b = await detachedSleep('reap-b');
    const broad = spawn(SANDBOX_EXEC, ['-p', BROAD, '/bin/sleep', '600'], { detached: true, stdio: 'ignore' });
    const plain = spawn('/bin/sleep', ['600'], { detached: true, stdio: 'ignore' });
    pids.push(broad.pid!, plain.pid!);
    broad.unref();
    plain.unref();
    // sandbox-exec применяет профиль и делает exec в sleep тем же pid.
    await waitFor(() => spawnSync('/bin/ps', ['-o', 'comm=', '-p', String(broad.pid)], { encoding: 'utf8' }).stdout.trim() === '/bin/sleep');

    // A — вне группы и сессии остановленного запуска: killGroup его не достаёт.
    expect(spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(a)], { encoding: 'utf8' }).stdout.trim()).toBe('1');
    for (const pid of [a, b, broad.pid!, plain.pid!]) expect(alive(pid)).toBe(true);

    const result = await reapOwnSandbox(ownSandboxRunService('reap-a'));
    expect(result).toEqual({ ok: true, killed: 1, left: 0 });
    await waitFor(() => !alive(a));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alive(b)).toBe(true);
    expect(alive(broad.pid!)).toBe(true);
    expect(alive(plain.pid!)).toBe(true);

    // Повтор — членов нет, никого не убивает.
    expect(await reapOwnSandbox(ownSandboxRunService('reap-a'))).toEqual({ ok: true, killed: 0, left: 0 });
    expect(await reapOwnSandbox(ownSandboxRunService('reap-b'))).toEqual({ ok: true, killed: 1, left: 0 });
    await waitFor(() => !alive(b));
  });

  /**
   * Цепочка fork (находка проверки 12.6): поколение делает fork и выходит через `LIFE_US` микросекунд, в каждом поколении —
   * `setsid`; две цепочки параллельно. Сама цепочка выходит через 30 с — уборка, если помощник не справился.
   */
  const CHAIN = `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <signal.h>
#include <time.h>
#include <unistd.h>
int main(int argc, char **argv) {
  const char *beat = argv[1]; int life = atoi(argv[2]);
  signal(SIGHUP, SIG_IGN); signal(SIGTERM, SIG_IGN);
  if (fork() != 0) return 0;
  time_t end = time(NULL) + 30; unsigned long gen = 0;
  for (;;) {
    pid_t p = fork();
    if (p > 0) _exit(0);
    if (p < 0) { usleep(2000); continue; }
    setsid(); gen++;
    if ((gen & 0x3f) == 0) {
      if (time(NULL) > end) _exit(0);
      int fd = open(beat, O_WRONLY | O_CREAT | O_TRUNC, 0600);
      if (fd >= 0) { char line[32]; int n = snprintf(line, sizeof line, "%lu\\n", gen); write(fd, line, n); close(fd); }
    }
    usleep(life);
  }
}
`;

  it.skipIf(!cc)('цепочки fork с setsid в каждом поколении добиты; метка B, чужая широкая песочница и обычный процесс живы и не остановлены', async () => {
    const chain = path.join(root, 'chain', 'clone', 'forkchain');
    const { sb, env } = await sandbox('chain', '/bin/sh', ['-c', `"$0" "$1" 300 </dev/null >/dev/null 2>&1 && "$0" "$2" 0 </dev/null >/dev/null 2>&1`, chain, path.join(root, 'chain', 'clone', 'beat-a'), path.join(root, 'chain', 'clone', 'beat-b')]);
    await writeFile(`${chain}.c`, CHAIN);
    const built = spawnSync('cc', ['-O2', '-o', chain, `${chain}.c`], { encoding: 'utf8' });
    expect(built.status, built.stderr).toBe(0);

    const b = await detachedSleep('chain-b');
    const broad = spawn(SANDBOX_EXEC, ['-p', BROAD, '/bin/sleep', '600'], { detached: true, stdio: 'ignore' });
    const plain = spawn('/bin/sleep', ['600'], { detached: true, stdio: 'ignore' });
    pids.push(broad.pid!, plain.pid!);
    broad.unref();
    plain.unref();
    await waitFor(() => spawnSync('/bin/ps', ['-o', 'comm=', '-p', String(broad.pid)], { encoding: 'utf8' }).stdout.trim() === '/bin/sleep');

    const started = spawnSync(sb.argv[0]!, sb.argv.slice(1), { cwd: sb.copy, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(started.stderr).toBe('');
    expect(started.status).toBe(0);
    const beat = async (name: string): Promise<string> => readFile(path.join(root, 'chain', 'clone', name), 'utf8').catch(() => '');
    // Обе цепочки живут: счётчики поколений растут.
    let seen = ['', ''];
    await waitFor(() => { void Promise.all([beat('beat-a'), beat('beat-b')]).then(([x, y]) => { seen = [x, y]; }); return seen[0] !== '' && seen[1] !== ''; }, 10_000);
    const first = seen;
    await waitFor(() => { void Promise.all([beat('beat-a'), beat('beat-b')]).then(([x, y]) => { seen = [x, y]; }); return seen[0] !== first[0] && seen[1] !== first[1]; }, 10_000);

    const result = await reapOwnSandbox(ownSandboxRunService('chain'));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const after = [await beat('beat-a'), await beat('beat-b')];
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect([await beat('beat-a'), await beat('beat-b')]).toEqual(after);
    // Членов не осталось: повтор никого не находит.
    expect(await reapOwnSandbox(ownSandboxRunService('chain'))).toEqual({ ok: true, killed: 0, left: 0 });

    const state = (pid: number): string => spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
    for (const pid of [b, broad.pid!, plain.pid!]) {
      expect(alive(pid), String(pid)).toBe(true);
      expect(state(pid), String(pid)).not.toMatch(/^T/);
    }
  }, 60_000);

  /**
   * Взаимное пробуждение (находка повторной проверки): четыре процесса, каждый в своей сессии, без паузы шлют друг другу
   * SIGCONT. Две линии проверяются порознь: профиль запрещает SIGCONT; без этой строки профиля помощник всё равно добивает.
   */
  const WAKERS = `#include <signal.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
int main(void) {
  signal(SIGHUP, SIG_IGN); signal(SIGTERM, SIG_IGN);
  if (fork() != 0) return 0;
  setsid();
  volatile pid_t *pids = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANON, -1, 0);
  int me = 0;
  for (int i = 1; i < 4; i++) if (fork() == 0) { me = i; setsid(); break; }
  pids[me] = getpid();
  time_t end = time(NULL) + 30;
  while (time(NULL) <= end) for (int i = 0; i < 4; i++) if (i != me && pids[i] > 1) kill(pids[i], SIGCONT);
  return 0;
}
`;
  const DENY_CONT = /^\(deny signal \(signal-number SIGCONT\)\).*\n/m;

  it.skipIf(!cc).each([['профиль запрещает SIGCONT', true], ['без запрета в профиле: вторая линия — помощник', false]] as const)('процессы, которые будят друг друга, добиты (%s)', async (_name, denied) => {
    const id = denied ? 'wakers-deny' : 'wakers-open';
    const bin = path.join(root, id, 'clone', 'wakers');
    const { sb, env } = await sandbox(id, '/bin/sh', ['-c', '"$0" </dev/null >/dev/null 2>&1', bin]);
    expect(sb.text).toMatch(DENY_CONT);
    if (!denied) await writeOwnSandboxProfile({ ...sb, text: sb.text.replace(DENY_CONT, '') });
    await writeFile(`${bin}.c`, WAKERS);
    const built = spawnSync('cc', ['-O2', '-o', bin, `${bin}.c`], { encoding: 'utf8' });
    expect(built.status, built.stderr).toBe(0);
    const started = spawnSync(sb.argv[0]!, sb.argv.slice(1), { cwd: sb.copy, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(started.stderr).toBe('');
    expect(started.status).toBe(0);
    const running = (): string[] => spawnSync('/usr/bin/pgrep', ['-f', bin], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    await waitFor(() => running().length === 4);
    pids.push(...running().map(Number));
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(await reapOwnSandbox(ownSandboxRunService(id))).toEqual({ ok: true, killed: 4, left: 0 });
    expect(running()).toEqual([]);
  }, 60_000);

  /**
   * Остановка терминала с меткой: ведущий (`sh`, в группе терминала) оставляет отсоединённый `sleep`. С меткой он после
   * выхода мёртв, итог — в `ExitInfo.reap`; контроль без метки: `killGroup` его не достаёт, процесс жив.
   */
  it.each([[true], [false]] as const)('spawnPty с меткой %s: отсоединённый процесс песочницы после остановки мёртв — %s', async (withLabel) => {
    const id = withLabel ? 'pty-on' : 'pty-off';
    const pidFile = path.join(root, id, 'clone', 'sleep.pid');
    // Node — с stdio на /dev/null: ioctl на терминал запуска профиль без TTY не даёт.
    const leader = `"$0" -e "$1" "$2" </dev/null >/dev/null 2>&1; exec /bin/sleep 600`;
    const { sb, env } = await sandbox(id, '/bin/sh', ['-c', leader, process.execPath, DETACH, pidFile]);
    const proc = spawnPty(
      { command: sb.argv[0]!, args: sb.argv.slice(1), cwd: sb.copy, env, killGroup: true, ...(withLabel ? { ownSandboxRunService: ownSandboxRunService(id) } : {}) },
      { cols: 80, rows: 24 },
    );
    let pid = 0;
    await waitFor(() => { void readFile(pidFile, 'utf8').then((text) => { pid = Number(text); }, () => {}); return pid > 0; }, 15_000);
    pids.push(pid);
    const exited = new Promise<ExitInfo>((resolve) => proc.onExit(resolve));
    proc.kill();
    const exit = await exited;
    if (withLabel) {
      expect(exit.reap).toEqual({ ok: true, killed: 1, left: 0 });
      await waitFor(() => !alive(pid));
    } else {
      expect(exit.reap).toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(alive(pid)).toBe(true);
    }
  }, 30_000);
});
