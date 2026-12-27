import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { SessionRef } from '@parley/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Log } from '../log.js';
import type { PtyHandle } from './pty-manager.js';
import { createProcessMonitor, KILL_AFTER_MS, POLL_INTERVAL_MS, PS_ARGS, PS_ARGV_ARGS } from './process-monitor.js';
import type { ProcessSnapshot } from './process-monitor.js';

const HEADER = '  PID  PPID  PGID  %CPU %MEM    RSS     ELAPSED STARTED                      UCOMM';
const STARTED = 'Sun Dec  6 10:00:00 2026';
/** argv команды инструмента Bash у Claude Code. */
const WRAPPER = '/bin/zsh -c source /h/.claude/shell-snapshots/snapshot-zsh-1-ab.sh && eval sleep';

const ref = (sessionId: string): SessionRef => ({ projectPath: '/p', workId: 'w', sessionId });

/** Ручка PTY: монитору нужны только `ref`, `pid` и `provider`. */
const handle = (sessionId: string, pid: number, provider: string | null = 'claude'): PtyHandle =>
  ({ ref: ref(sessionId), pid, provider }) as PtyHandle;

/** pid, ppid, ucomm и то, что отличается от обычного: по умолчанию процесс — лидер своей группы. */
type Row = [number, number, string, { pgid?: number; elapsed?: string; started?: string }?];

/** Строки `ps`; `ucomm` дополняется пробелами до 16, как делает macOS. */
const psOutput = (rows: Row[]): string =>
  [
    HEADER,
    ...rows.map(([pid, ppid, name, extra]) =>
      `${pid} ${ppid} ${extra?.pgid ?? pid} 0.4 0.1 20480 ${extra?.elapsed ?? '00:30'} ${extra?.started ?? STARTED} ${name.padEnd(16)}`),
    '',
  ].join('\n');

interface FakeChild extends EventEmitter {
  stdout: Readable;
  kill: ReturnType<typeof vi.fn>;
}

/**
 * Fake `spawn`: отдаёт готовый вывод `ps`. `delayMs` — сколько ps «работает» (по fake-таймерам),
 * без него отвечает в микрозадаче; `closes: false` — висит до таймаута. Каждый вызов — свой child.
 */
function fakeSpawn(options: {
  output?: string | (() => string);
  code?: number | (() => number);
  closes?: boolean;
  delayMs?: number;
  throws?: boolean;
  /** argv по pid для второго `ps`; чего тут нет, то обёртка команды Claude. */
  argv?: Record<number, string>;
  argvCode?: number;
} = {}) {
  const spawnFn = vi.fn<(command: string, args: string[], options: { env?: Record<string, string> }) => FakeChild>((_command, args) => {
    const askArgv = args.includes('pid=,args=');
    if (options.throws === true) throw new Error('spawn ps ENOENT');
    const child = new EventEmitter() as FakeChild;
    child.stdout = new Readable({ read() {} });
    child.kill = vi.fn();
    const finish = (): void => {
      const main = typeof options.output === 'function' ? options.output() : (options.output ?? '');
      child.stdout.push(askArgv
        ? (args.at(-1) ?? '').split(',').map((pid) => `${pid.padStart(6)} ${options.argv?.[Number(pid)] ?? WRAPPER}`).join('\n')
        : main);
      child.stdout.push(null);
      const code = askArgv ? options.argvCode : typeof options.code === 'function' ? options.code() : options.code;
      child.stdout.once('end', () => child.emit('close', code ?? 0));
    };
    if (options.closes !== false) {
      // Задержка — только у главного `ps`: второй отвечает сразу.
      if (options.delayMs === undefined || askArgv) queueMicrotask(finish);
      else setTimeout(finish, options.delayMs);
    }
    return child;
  });
  /** Сколько раз спрашивали дерево процессов (без запросов argv). */
  const polls = (): number => spawnFn.mock.calls.filter(([, args]) => !args.includes('pid=,args=')).length;
  return { spawnFn: spawnFn as unknown as typeof spawn, mock: spawnFn, polls };
}

const silentLog = (): Log => ({ info: () => {}, warn: () => {} });

const collect = () => {
  const seen: Array<{ sessionId: string; names: string[]; snapshot: ProcessSnapshot | null }> = [];
  return {
    seen,
    listener: (r: SessionRef, snapshot: ProcessSnapshot | null) =>
      seen.push({ sessionId: r.sessionId, names: snapshot?.processes.map((p) => p.name).sort() ?? [], snapshot }),
  };
};

/** Монитор с одним PTY; возвращает снимок первого опроса. */
async function snapshotOf(rows: Row[], provider: string | null, argv?: Record<number, string>) {
  const root = 1;
  const { spawnFn } = fakeSpawn({ output: psOutput(rows), argv });
  const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', root, provider)], spawn: spawnFn });
  const seen = collect();
  const off = monitor.subscribe(ref('s-1'), seen.listener);
  await monitor.refresh();
  off();
  monitor.stop();
  return seen.seen[0];
}

afterEach(() => {
  vi.useRealTimers();
});

describe('колонки и локаль', () => {
  it('запрашивает ucomm, а не comm и не args', () => {
    expect(PS_ARGS).toEqual(['-axo', 'pid,ppid,pgid,%cpu,%mem,rss,etime,lstart,ucomm']);
    expect(PS_ARGV_ARGS).toEqual(['-ww', '-o', 'pid=,args=', '-p']);
  });

  it('ps запускается с LC_ALL=C: запятая вместо точки в локали ru_RU ломала бы %cpu', async () => {
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    await monitor.refresh();
    const options = mock.mock.calls[0]?.[2];
    expect(options?.env?.LC_ALL).toBe('C');
    monitor.stop();
  });
});

describe('классификация по дереву (фикстуры живого замера 2026-11-09)', () => {
  it('Claude в простое: MCP, caffeinate и вложенные node — не команды, снимок пуст и доступен', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, '2.1.319'],
        [2, 1, 'node'],
        [3, 1, 'caffeinate'],
        [4, 1, 'mcp-server-darwi'],
        [5, 1, 'node'],
        [6, 5, 'node'],
        [7, 6, 'node'],
      ],
      'claude',
    );
    expect(seen?.snapshot).toEqual({ processes: [], approximate: false });
  });

  it('Claude: zsh → docker, head — одна команда с именем первого не-оболочки', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, '2.1.319'],
        [2, 1, 'zsh'],
        [3, 2, 'docker'],
        [4, 2, 'head'],
      ],
      'claude',
    );
    expect(seen?.names).toEqual(['docker']);
  });

  it('custom-claude-api классифицируется как Claude', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, '2.1.319'],
        [2, 1, 'node'],
        [3, 1, 'zsh'],
        [4, 3, 'sleep'],
      ],
      'custom-claude-api',
    );
    expect(seen?.names).toEqual(['sleep']);
    expect(seen?.snapshot?.approximate).toBe(false);
  });

  it('Codex в простое: node → codex → node, node_repl, codex-code-mode- — пустой приблизительный снимок', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, 'node'],
        [2, 1, 'codex'],
        [3, 2, 'node'],
        [4, 1, 'node'],
        [5, 4, 'node_repl'],
        [6, 2, 'codex-code-mode-'],
      ],
      'codex',
    );
    expect(seen?.snapshot).toEqual({ processes: [], approximate: true });
  });

  it('Codex: прямой sleep под codex виден', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, 'node'],
        [2, 1, 'codex'],
        [3, 2, 'sleep'],
      ],
      'codex',
    );
    expect(seen?.names).toEqual(['sleep']);
  });

  it('Codex: zsh → sleep, cat — одна запись на верхний процесс', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, 'node'],
        [2, 1, 'codex'],
        [3, 2, 'zsh'],
        [4, 3, 'sleep'],
        [5, 3, 'cat'],
      ],
      'codex',
    );
    expect(seen?.names).toEqual(['sleep']);
  });

  it('Codex: прямой node скрыт, node → sh → vitest — одна запись vitest', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, 'node'],
        [2, 1, 'codex'],
        [3, 2, 'node'],
        [4, 3, 'sh'],
        [5, 4, 'vitest'],
        [6, 1, 'node'],
      ],
      'codex',
    );
    expect(seen?.names).toEqual(['vitest']);
  });

  it('корень агента в список не попадает, чужие процессы тоже', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, 'zsh'],
        [2, 1, 'zsh'],
        [900, 1000, 'zsh'],
      ],
      'claude',
    );
    expect(seen?.snapshot?.processes.map((p) => p.pid)).toEqual([2]);
  });

  it('метрики разобраны числами, имя без хвостовых пробелов ucomm', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, '2.1.319'],
        [2, 1, 'mcp-server-darwi'],
        [3, 1, 'zsh'],
      ],
      'claude',
    );
    expect(seen?.snapshot?.processes).toEqual([{ pid: 3, name: 'zsh', elapsed: '00:30', cpuPct: 0.4, memPct: 0.1, rssKb: 20480, stoppable: true }]);
  });
});

describe('одна запись — одна команда', () => {
  const gitTriple: Row[] = [[1, 0, '2.1.319'], [2, 1, 'sh'], [3, 2, 'git', { pgid: 2 }], [4, 3, 'sh', { pgid: 2 }]];
  const fsmonitor = '/bin/sh -c exec 3<&0; "$@" & wait /usr/bin/git fsmonitor--daemon run';

  it('служебная тройка git у Claude — не команда', async () => {
    const seen = await snapshotOf(gitTriple, 'claude', { 2: fsmonitor });
    expect(seen?.snapshot).toEqual({ processes: [], approximate: false });
  });

  it('zsh(snapshot) → python → ps — одна команда: имя python, метрики суммой, время корня', async () => {
    const seen = await snapshotOf(
      [
        [1, 0, '2.1.319'],
        [2, 1, 'zsh', { elapsed: '05:00' }],
        [3, 2, 'python', { pgid: 2, elapsed: '00:09' }],
        [4, 3, 'ps', { pgid: 2, elapsed: '00:00' }],
      ],
      'claude',
    );
    expect(seen?.snapshot?.processes).toEqual([
      { pid: 2, name: 'python', elapsed: '05:00', cpuPct: 1.2, memPct: 0.3, rssKb: 61440, stoppable: true },
    ]);
  });

  it('две команды — две записи; признак в конце argv (файл cwd) тоже узнаётся', async () => {
    const seen = await snapshotOf(
      [[1, 0, '2.1.319'], [2, 1, 'zsh'], [3, 2, 'sleep'], [4, 1, 'bash'], [5, 4, 'docker'], ...gitTriple.slice(1).map(([pid, ppid, name]): Row => [pid + 10, ppid === 1 ? 1 : ppid + 10, name])],
      'claude',
      { 4: '/bin/bash -c eval docker build . && pwd -P >| /var/folders/xx/T/claude-1a2f-cwd', 12: fsmonitor },
    );
    expect(seen?.snapshot?.processes.map((p) => [p.pid, p.name])).toEqual([[2, 'sleep'], [4, 'docker']]);
  });

  it.each(['codex', 'qwen', 'opencode', null])('%s: argv не читается, запись на каждый верхний процесс-команду', async (provider) => {
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([[1, 0, 'node'], [2, 1, 'bash'], [3, 2, 'sleep'], [4, 1, 'zsh']]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1, provider)], spawn: spawnFn });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    await monitor.refresh();
    expect(seen.seen[0]?.snapshot?.processes.map((p) => [p.pid, p.name])).toEqual([[2, 'sleep'], [4, 'zsh']]);
    expect(mock).toHaveBeenCalledTimes(1);
    monitor.stop();
  });

  it('argv спрашивается только у верхних оболочек Claude, своим вызовом и с LC_ALL=C', async () => {
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([[2, 1, 'zsh'], [3, 2, 'sh'], [4, 1, 'node'], [5, 4, 'bash']]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    await monitor.refresh();
    expect(mock.mock.calls[1]?.[1]).toEqual([...PS_ARGV_ARGS, `${process.pid},2,5`]);
    expect(mock.mock.calls[1]?.[2].env?.LC_ALL).toBe('C');
    monitor.stop();
  });

  it.each([0, 2])('токен из argv не попадает ни в снимок, ни в журнал (код второго ps %i)', async (argvCode) => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const { spawnFn } = fakeSpawn({ output: psOutput([[2, 1, 'zsh'], [3, 2, 'sleep']]), argv: { 2: `${WRAPPER} --token=SECRET-PROBE` }, argvCode });
    const monitor = createProcessMonitor({ log, livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    await monitor.refresh();
    // Ответа нет — это «нет данных», а не «команд нет».
    expect(seen.seen[0]?.snapshot === null).toBe(argvCode !== 0);
    expect(JSON.stringify([seen.seen, log.info.mock.calls, log.warn.mock.calls])).not.toContain('SECRET-PROBE');
    monitor.stop();
  });

  it('stoppable только у лидера своей группы, не совпадающей с группой CLI', async () => {
    const seen = await snapshotOf(
      [[1, 0, '2.1.319', { pgid: 7 }], [2, 1, 'zsh'], [3, 1, 'zsh', { pgid: 7 }], [7, 1, 'zsh']],
      'claude',
    );
    expect(seen?.snapshot?.processes.map((p) => [p.pid, p.stoppable])).toEqual([[2, true], [3, false], [7, false]]);
  });
});

describe('остановка команды', () => {
  const cli: Row = [10, 1, '2.1.319'];
  const command: Row = [20, 10, 'zsh', { elapsed: '01:00' }];
  const child: Row = [21, 20, 'sleep', { pgid: 20 }];
  const git: Row = [30, 10, 'sh'];
  const follower: Row = [40, 10, 'zsh', { pgid: 10 }];
  const otherCli: Row = [50, 1, '2.1.319'];
  const otherCommand: Row = [60, 50, 'zsh'];
  const all = [cli, command, child, git, follower, otherCli, otherCommand];

  /** Монитор на поддельном `ps`: `world.rows` меняется по ходу теста, сигналы только записываются. */
  function setup(rows: Row[] = all, options: { code?: number | (() => number); argvCode?: number } = {}) {
    const world = { rows, handles: [handle('s-1', 10), handle('s-2', 50)] };
    const fake = fakeSpawn({ output: () => psOutput(world.rows), argv: { 30: '/bin/sh -c git fsmonitor--daemon run' }, ...options });
    const kill = vi.fn<(pid: number, signal?: string | number) => true>(() => true);
    const monitor = createProcessMonitor({
      log: silentLog(), livePtys: () => world.handles, spawn: fake.spawnFn, kill: kill as typeof process.kill, killAfterMs: 5,
    });
    return { world, kill, monitor, ...fake };
  }

  it('TERM, затем KILL той же команде, которая не вышла', async () => {
    const { monitor, kill } = setup();
    await expect(monitor.stopCommand(ref('s-1'), 20, '00:59')).resolves.toBe(true);
    expect(kill.mock.calls).toEqual([[-20, 'SIGTERM'], [-20, 'SIGKILL']]);
  });

  it.each([
    ['чужой pid', 's-1', 9999],
    ['pid другой сессии', 's-1', 60],
    ['потомок команды', 's-1', 21],
    ['служебный git', 's-1', 30],
    ['не лидер группы', 's-1', 40],
    ['сам CLI', 's-1', 10],
    ['сессия без PTY', 's-3', 20],
  ])('%s — сигнала нет', async (_case, sessionId, pid) => {
    const { monitor, kill } = setup();
    await expect(monitor.stopCommand(ref(sessionId), pid)).resolves.toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([{ code: 1 }, { argvCode: 2 }])('ps не ответил (%o) — сигнала нет', async (options) => {
    const { monitor, kill } = setup(all, options);
    await expect(monitor.stopCommand(ref('s-1'), 20)).resolves.toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it('процесс моложе того, что видел клиент (номер выдан заново), или elapsed непонятен — сигнала нет', async () => {
    const { monitor, kill } = setup();
    await expect(monitor.stopCommand(ref('s-1'), 20, '01:01')).resolves.toBe(false);
    await expect(monitor.stopCommand(ref('s-1'), 20, '1-00:00:00')).resolves.toBe(false);
    await expect(monitor.stopCommand(ref('s-1'), 20, 'давно')).resolves.toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it.each([
    ['никого не осталось', [cli] as Row[]],
    ['номер занят другой командой', [cli, [20, 10, 'zsh', { started: 'Sun Dec  6 10:05:00 2026' }]] as Row[]],
    ['в группе только чужие pid и lstart', [cli, [99, 1, 'python', { pgid: 20 }], [21, 1, 'sleep', { pgid: 20, started: 'Sun Dec  6 10:05:00 2026' }]] as Row[]],
    ['прежний потомок уже в другой группе', [cli, [21, 1, 'sleep']] as Row[]],
  ])('после TERM %s — KILL нет', async (_case, after) => {
    const { world, monitor, kill } = setup();
    kill.mockImplementation(() => { world.rows = after; return true; });
    await expect(monitor.stopCommand(ref('s-1'), 20)).resolves.toBe(true);
    expect(kill.mock.calls).toEqual([[-20, 'SIGTERM']]);
  });

  it.each([
    ['оболочка вышла, потомок остался в группе', (world: ReturnType<typeof setup>['world']) => { world.rows = [cli, [21, 1, 'sleep', { pgid: 20 }]]; }],
    ['PTY сессии вышел, а группа жива', (world: ReturnType<typeof setup>['world']) => { world.handles = []; }],
  ])('после TERM %s — KILL группе', async (_case, change) => {
    const { world, monitor, kill } = setup();
    kill.mockImplementationOnce(() => { change(world); return true; });
    await expect(monitor.stopCommand(ref('s-1'), 20)).resolves.toBe(true);
    expect(kill.mock.calls).toEqual([[-20, 'SIGTERM'], [-20, 'SIGKILL']]);
  });

  it('после TERM ps не ответил — KILL нет и успеха не объявлено', async () => {
    let code = 0;
    const { monitor, kill } = setup(all, { code: () => code });
    kill.mockImplementation(() => { code = 1; return true; });
    await expect(monitor.stopCommand(ref('s-1'), 20)).resolves.toBe(false);
    expect(kill.mock.calls).toEqual([[-20, 'SIGTERM']]);
  });

  it.each([['ESRCH', true], ['EPERM', false]])('kill бросил %s — stopped %s', async (code, stopped) => {
    const { world, monitor, kill } = setup();
    kill.mockImplementation(() => {
      world.rows = [cli];
      throw Object.assign(new Error(code), { code });
    });
    await expect(monitor.stopCommand(ref('s-1'), 20)).resolves.toBe(stopped);
  });

  it('пауза перед KILL — три секунды; после остановки подписчик получает свежий снимок', async () => {
    vi.useFakeTimers();
    const { spawnFn } = fakeSpawn({ output: () => psOutput(rows) });
    let rows = [cli, command];
    const kill = vi.fn<(pid: number, signal?: string | number) => true>(() => true);
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 10)], spawn: spawnFn, kill: kill as typeof process.kill });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    const stopping = monitor.stopCommand(ref('s-1'), 20);
    await vi.advanceTimersByTimeAsync(KILL_AFTER_MS - 1);
    expect(kill).toHaveBeenCalledTimes(1);
    kill.mockImplementation(() => { rows = [cli]; return true; });
    await vi.advanceTimersByTimeAsync(1);
    await expect(stopping).resolves.toBe(true);
    expect(kill).toHaveBeenLastCalledWith(-20, 'SIGKILL');
    expect(seen.seen.at(-1)?.snapshot?.processes).toEqual([]);
    monitor.stop();
  });
});

// Настоящие сигналы — только группе, которую этот же тест и запустил.
describe.skipIf(process.platform === 'win32')('остановка настоящего дерева sh → sleep', () => {
  it.each([
    ['выходит по TERM', 'sleep 30 & wait', ['SIGTERM']],
    ['вся не слушает TERM', "trap '' TERM; sleep 30 & wait", ['SIGTERM', 'SIGKILL']],
    ['выходит по TERM, а потомок его не слушает', "(trap '' TERM; exec sleep 30) & wait", ['SIGTERM', 'SIGKILL']],
  ])('команда %s: в группе не остаётся никого', async (_case, body, signals) => {
    const { spawn: realSpawn, execFileSync } = await import('node:child_process');
    const child = realSpawn('sh', ['-c', `: /shell-snapshots/snapshot-test; ${body}`], { stdio: 'ignore', detached: true });
    const group = child.pid as number;
    const members = (): string[] =>
      execFileSync('ps', ['-axo', 'pgid=,ucomm=']).toString().split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter(([pgid]) => Number(pgid) === group)
        .map(([, name]) => name as string);
    const sent: unknown[] = [];
    const kill = ((pid: number, signal: NodeJS.Signals) => {
      expect(pid).toBe(-group);
      sent.push(signal);
      return process.kill(pid, signal);
    }) as typeof process.kill;
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', process.pid)], kill, killAfterMs: 500 });
    try {
      // `sleep` в списке — значит `trap` уже поставлен.
      await vi.waitFor(() => expect(members()).toEqual(expect.arrayContaining(['sleep'])), { timeout: 5000 });
      expect(members()).toHaveLength(2);
      await expect(monitor.stopCommand(ref('s-1'), group)).resolves.toBe(true);
      await vi.waitFor(() => expect(members()).toEqual([]), { timeout: 5000 });
      expect(sent).toEqual(signals);
    } finally {
      monitor.stop();
      try { process.kill(-group, 'SIGKILL'); } catch { /* уже нет */ }
    }
  }, 20_000);
});

describe('настоящий ps', () => {
  it.skipIf(process.platform === 'win32')('подменённый argv[0] с токеном не попадает в снимок, имя — sleep, cpuPct — число', async () => {
    const { spawn: realSpawn } = await import('node:child_process');
    const previous = process.env.LC_ALL;
    process.env.LC_ALL = 'ru_RU.UTF-8';   // монитор обязан сам вернуть C
    const script = ': /shell-snapshots/snapshot-test; (exec -a "fake --token=SECRET-PROBE" sleep 30) & wait';
    const child = realSpawn('bash', ['-c', script], { stdio: 'ignore', detached: true });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', process.pid)] });
    const snapshots: Array<ProcessSnapshot | null> = [];
    monitor.subscribe(ref('s-1'), (_ref, snapshot) => snapshots.push(snapshot));
    try {
      let found: ProcessSnapshot | undefined;
      for (let attempt = 0; attempt < 30 && found === undefined; attempt += 1) {
        await monitor.refresh();
        found = snapshots.at(-1)?.processes.some((p) => p.name === 'sleep') === true ? (snapshots.at(-1) ?? undefined) : undefined;
        if (found === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(found, 'sleep не появился в снимке').toBeDefined();
      const sleep = found?.processes.find((p) => p.name === 'sleep');
      expect(typeof sleep?.cpuPct).toBe('number');
      expect(JSON.stringify(snapshots)).not.toContain('SECRET-PROBE');
      expect(JSON.stringify(snapshots)).not.toContain('fake');
    } finally {
      monitor.stop();
      try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* уже нет */ }
      if (previous === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = previous;
    }
  });
});

describe('жизненный цикл и таймер', () => {
  it('один ps на тик обслуживает все живые PTY', async () => {
    const { spawnFn, mock, polls } = fakeSpawn({ output: psOutput([[2, 1, 'zsh'], [3, 1, 'zsh']]) });
    const monitor = createProcessMonitor({
      log: silentLog(),
      livePtys: () => [handle('s-1', 1), handle('s-2', 1)],
      spawn: spawnFn,
    });
    const first = collect();
    const second = collect();
    monitor.subscribe(ref('s-1'), first.listener);
    monitor.subscribe(ref('s-2'), second.listener);
    await monitor.refresh();
    expect(polls()).toBe(1);
    // И один `ps` с argv на всех.
    expect(mock).toHaveBeenCalledTimes(2);
    expect(first.seen).toHaveLength(1);
    expect(second.seen).toHaveLength(1);
    monitor.stop();
  });

  it('несколько сессий: у каждой свой снимок по своему PID', async () => {
    const { spawnFn } = fakeSpawn({ output: psOutput([[2, 1, 'zsh'], [3, 2, 'sleep'], [12, 11, 'bash']]) });
    const monitor = createProcessMonitor({
      log: silentLog(),
      livePtys: () => [handle('s-1', 1), handle('s-2', 11)],
      spawn: spawnFn,
    });
    const first = collect();
    const second = collect();
    monitor.subscribe(ref('s-1'), first.listener);
    monitor.subscribe(ref('s-2'), second.listener);
    await monitor.refresh();
    expect(first.seen[0]?.names).toEqual(['sleep']);
    expect(second.seen[0]?.names).toEqual(['bash']);
    monitor.stop();
  });

  it('опрос идёт по таймеру, один ps на тик; последний ушёл — таймер снят', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    const off = monitor.subscribe(ref('s-1'), () => {});
    expect(mock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(mock).toHaveBeenCalledTimes(3);
    off();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('повторная отписка безвредна, таймер остаётся у живого подписчика', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    const offA = monitor.subscribe(ref('s-1'), () => {});
    monitor.subscribe(ref('s-1'), () => {});
    offA();
    offA();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    expect(mock).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it('сессия без подписчиков не получает снимок и не заводит ps', async () => {
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    await monitor.refresh();
    expect(mock).not.toHaveBeenCalled();
  });

  it('подписчик есть, живого PTY с подписчиком нет — ps не запускается', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]) });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-2', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    await monitor.refresh();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(mock).not.toHaveBeenCalled();
    monitor.stop();
  });
});

describe('регрессии таймера при ненулевой длительности ps', () => {
  const SLOW_MS = 500;

  it('подписчик во время опроса не удваивает цепочку: не больше 10 ps за 10 интервалов', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]), delayMs: SLOW_MS });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 100);   // первый ps идёт
    monitor.subscribe(ref('s-1'), () => {});   // подписчик приходит во время опроса
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 9 - 100);
    expect(mock.mock.calls.length).toBeLessThanOrEqual(10);
    monitor.stop();
  });

  it('refresh() во время идущего таймера и подписка во время опроса не плодят таймеры', async () => {
    vi.useFakeTimers();
    const { spawnFn } = fakeSpawn({ output: psOutput([]), delayMs: SLOW_MS });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    const pending = monitor.refresh();
    monitor.subscribe(ref('s-1'), () => {});
    await vi.advanceTimersByTimeAsync(SLOW_MS);
    await pending;
    // Ожидающий тик ровно один (setTimeout-таймер ps уже отработал).
    expect(vi.getTimerCount()).toBe(1);
    monitor.stop();
  });

  it('stop() во время опроса: после него нет ни одного ps', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]), delayMs: SLOW_MS });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 100);
    expect(mock).toHaveBeenCalledTimes(1);
    monitor.stop();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('отписка последнего клиента во время опроса: после неё нет ни одного ps', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ output: psOutput([]), delayMs: SLOW_MS });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    const off = monitor.subscribe(ref('s-1'), () => {});
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 100);
    off();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 10);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('refresh() во время опроса ждёт его завершения, новый подписчик получает снимок', async () => {
    vi.useFakeTimers();
    const { spawnFn, polls } = fakeSpawn({ output: psOutput([[2, 1, 'zsh']]), delayMs: SLOW_MS });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    monitor.subscribe(ref('s-1'), () => {});
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 100);   // опрос идёт
    const late = collect();
    monitor.subscribe(ref('s-1'), late.listener);
    let done = false;
    const pending = monitor.refresh().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(SLOW_MS - 150);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(done).toBe(true);
    expect(polls()).toBe(1);
    expect(late.seen[0]?.names).toEqual(['zsh']);
    monitor.stop();
  });
});

describe('сбои ps', () => {
  it('таймаут: подписчик получает null, следующий тик работает', async () => {
    vi.useFakeTimers();
    const { spawnFn, mock } = fakeSpawn({ closes: false });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn, timeoutMs: 1000 });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 1000);
    expect(seen.seen).toHaveLength(1);
    expect(seen.seen[0]?.snapshot).toBeNull();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS + 1000);
    expect(mock).toHaveBeenCalledTimes(2);
    monitor.stop();
  });

  it('ненулевой код ps: подписчик получает null', async () => {
    const { spawnFn } = fakeSpawn({ output: psOutput([[2, 1, 'zsh']]), code: 1 });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    await monitor.refresh();
    expect(seen.seen[0]?.snapshot).toBeNull();
    monitor.stop();
  });

  it('ошибка запуска ps не роняет монитор и тоже даёт null', async () => {
    const { spawnFn } = fakeSpawn({ throws: true });
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => [handle('s-1', 1)], spawn: spawnFn });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    await expect(monitor.refresh()).resolves.toBeUndefined();
    expect(seen.seen[0]?.snapshot).toBeNull();
    monitor.stop();
  });

  it('снимок вышедшего PTY после опроса не рассылается', async () => {
    let live = true;
    const { spawnFn } = fakeSpawn({ output: psOutput([[2, 1, 'zsh']]), delayMs: 100 });
    vi.useFakeTimers();
    const monitor = createProcessMonitor({ log: silentLog(), livePtys: () => (live ? [handle('s-1', 1)] : []), spawn: spawnFn });
    const seen = collect();
    monitor.subscribe(ref('s-1'), seen.listener);
    const pending = monitor.refresh();
    live = false;   // PTY вышел, пока шёл ps
    await vi.advanceTimersByTimeAsync(200);
    await pending;
    expect(seen.seen).toHaveLength(0);
    monitor.stop();
  });
});
