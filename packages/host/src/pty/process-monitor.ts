/**
 * Снимок процессов, принадлежащих PTY сессий, для тулбара окна (план
 * `docs/plans/2026-11-09-session-shell-processes-plan.md`, этап A).
 *
 * Один `ps` на тик обслуживает все живые PTY: дерево строится по `ppid`, а не отдельным
 * вызовом на сессию. Наружу уходят только имя исполняемого файла и наблюдаемые метрики;
 * argv, окружение, cwd и полные строки `ps` не покидают модуль (b-030: в argv codex лежит
 * `PARLEY_AGENT_TOKEN`). argv читается вторым `ps` и только у верхних оболочек Claude, ради
 * признака команды: от строки остаётся один pid.
 */

import { spawn } from 'node:child_process';
import { byFamily } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import type { Log } from '../log.js';
import type { PtyHandle } from './pty-manager.js';

/**
 * Имя берётся из `ucomm`, не из `comm`: на macOS `comm` отдаёт подменённый `argv[0]` и
 * `process.title` (то есть и токен из `exec -a 'x --token=…'`), `ucomm` — настоящее имя
 * исполняемого файла, до 16 символов с пробелами справа. Архив диагностики
 * (`packages/desktop/src/main/diagnostics/processes.ts`) запрашивает `comm` и держит свой
 * регексп, поэтому `PS_ARGS` хоста и окна различаются намеренно.
 */
export const PS_ARGS = ['-axo', 'pid,ppid,pgid,%cpu,%mem,rss,etime,lstart,ucomm'] as const;

/** `-ww`: без него `ps` вне терминала вправе обрезать argv, а признак команды бывает в его конце. */
export const PS_ARGV_ARGS = ['-ww', '-o', 'pid=,args=', '-p'] as const;

/** Сколько даётся команде на выход по `SIGTERM` до `SIGKILL`. */
export const KILL_AFTER_MS = 3000;

/** Опрос раз в 2 секунды (решение 2 плана). */
export const POLL_INTERVAL_MS = 2000;

const PS_TIMEOUT_MS = 5000;

/** Семь колонок, `lstart` из пяти слов и `ucomm` — остаток строки, в нём бывают пробелы. */
const PS_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/;

/** Обёртка команды инструмента Bash у Claude Code; прочие его оболочки (служебный git, хуки) — не команды. */
const CLAUDE_COMMAND = /\/shell-snapshots\/snapshot-|pwd -P >\| \S*claude-[0-9a-f]+-cwd/;

/** Оболочки: у всех провайдеров, кроме `codex`, команда человека — поддерево первой оболочки (решение 4). */
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'csh', 'tcsh']);

const isShell = (name: string): boolean => SHELLS.has(name.toLowerCase().replace(/^-/, ''));

const isClaudeFamily = (provider: string | null): boolean =>
  provider !== null && byFamily(provider, { claude: true, codex: false, qwen: false, opencode: false, neutral: false });

/**
 * Процесс-команда по решению 4 плана. Остальные процессы дерева — служебные: классификатор проходит
 * сквозь них. У Codex классификация приблизительна (прямой `node`-потомок скрыт, служебные `git`,
 * `zsh` при старте видны).
 */
function isCommandProcess(name: string, provider: string | null): boolean {
  const lower = name.toLowerCase().replace(/^-/, '');
  const shell = isShell(name);
  if (provider === null) return shell;
  return byFamily(provider, {
    claude: shell,
    codex: lower !== 'node' && lower !== 'node_repl' && !lower.startsWith('codex'),
    qwen: shell,
    opencode: shell,
    neutral: shell,
  });
}

/** Одна команда агента: только безопасные поля, без argv. CPU и память — сумма её поддерева. */
export interface MonitoredProcess {
  /** Корень команды. */
  pid: number;
  /** `ucomm` без хвостовых пробелов (macOS: до 16 символов). */
  name: string;
  /** `etime` как выдал `ps` (`01:02:03`, `2-03:04:05`): разбор в длительность — дело UI. */
  elapsed: string;
  cpuPct: number | null;
  memPct: number | null;
  rssKb: number | null;
  /** Корень команды — лидер своей группы, и это не группа CLI: её можно остановить целиком. */
  stoppable: boolean;
}

/** Снимок процессов одной сессии. `approximate` — классификация неполна (Codex). */
export interface ProcessSnapshot {
  processes: MonitoredProcess[];
  approximate: boolean;
}

interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** `lstart`: вместе с pid отличает процесс от занявшего тот же номер. */
  started: string;
  cpuPct: number | null;
  memPct: number | null;
  rssKb: number | null;
  elapsed: string;
  name: string;
}

const psNumber = (text: string): number | null => {
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
};

/** Разбор вывода `ps` без заголовка; строки чужого формата пропускаются. */
function parsePsRows(output: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of output.split('\n').slice(1)) {
    const match = PS_ROW.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      cpuPct: psNumber(match[4] as string),
      memPct: psNumber(match[5] as string),
      rssKb: psNumber(match[6] as string),
      elapsed: match[7] as string,
      started: match[8] as string,
      name: (match[9] as string).trim(),
    });
  }
  return rows;
}

/** Секунды из `etime` (`[[dd-]hh:]mm:ss`); не тот формат — `NaN`. */
function elapsedSeconds(etime: string): number {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!match) return Number.NaN;
  const [, days = '0', hours = '0', minutes, seconds] = match;
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

function childrenByParent(rows: readonly PsRow[]): Map<number, PsRow[]> {
  const childrenOf = new Map<number, PsRow[]>();
  for (const row of [...rows].sort((a, b) => a.pid - b.pid)) {
    const siblings = childrenOf.get(row.ppid);
    if (siblings) siblings.push(row);
    else childrenOf.set(row.ppid, [row]);
  }
  return childrenOf;
}

/**
 * Верхние процессы-команды под корнем PTY: обход идёт сквозь служебные процессы и в найденную команду
 * не заходит. Сам корень не включается.
 */
function commandRoots(childrenOf: ReadonlyMap<number, PsRow[]>, root: number, provider: string | null): PsRow[] {
  const seen = new Set<number>([root]);
  const found: PsRow[] = [];
  const walk = (pid: number): void => {
    for (const child of childrenOf.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (isCommandProcess(child.name, provider)) found.push(child);
      else walk(child.pid);
    }
  };
  walk(root);
  return found;
}

const sum = (values: Array<number | null>): number | null => {
  const known = values.filter((value) => value !== null);
  // Десятые: `ps` точнее не даёт, а сложение долей даёт хвосты вроде 1.2000000000000002.
  return known.length === 0 ? null : Math.round(known.reduce((total, value) => total + value, 0) * 10) / 10;
};

/** Корень команды и всё под ним — одна запись. `cliGroup` — группа корня PTY. */
function describeCommand(childrenOf: ReadonlyMap<number, PsRow[]>, command: PsRow, ptyPid: number, cliGroup: number | undefined): MonitoredProcess {
  const tree = [command];
  const seen = new Set<number>([command.pid]);
  for (let index = 0; index < tree.length; index += 1) {
    for (const child of childrenOf.get((tree[index] as PsRow).pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      tree.push(child);
    }
  }
  return {
    pid: command.pid,
    name: (tree.slice(1).find((row) => !isShell(row.name)) ?? command).name,
    elapsed: command.elapsed,
    cpuPct: sum(tree.map((row) => row.cpuPct)),
    memPct: sum(tree.map((row) => row.memPct)),
    rssKb: sum(tree.map((row) => row.rssKb)),
    // `> 1` — `kill(-1)` и `kill(-0)` разослали бы сигнал далеко за пределы команды.
    stoppable: command.pid > 1 && command.pgid === command.pid && command.pgid !== cliGroup && command.pgid !== ptyPid,
  };
}

/** pid вместе с временем старта: занявший освободившийся номер даёт другой ключ. */
const memberKey = (row: PsRow): string => `${row.pid} ${row.started}`;

/** Команды одной сессии вместе с тем, что наружу не уходит. */
interface Command {
  process: MonitoredProcess;
  /** Кто сейчас в группе команды (`memberKey`): по ним после `SIGTERM` узнаётся, осталось ли кого добить. */
  members: ReadonlySet<string>;
}

type Listener = (ref: SessionRef, snapshot: ProcessSnapshot | null) => void;

export interface ProcessMonitorDeps {
  log: Log;
  /** Живые PTY на момент тика; пустой список не опрашивается. */
  livePtys: () => PtyHandle[];
  /** Подменяется в тестах. */
  spawn?: typeof spawn;
  /** Подменяется в тестах. */
  kill?: typeof process.kill;
  intervalMs?: number;
  timeoutMs?: number;
  killAfterMs?: number;
}

export interface ProcessMonitor {
  /**
   * Подписка на снимки сессии; возвращает отписку. `null` в слушателе — опрос не удался (сбой,
   * таймаут, ненулевой код `ps`): данных нет, а не «процессов нет».
   */
  subscribe(ref: SessionRef, listener: Listener): () => void;
  /** Немедленный опрос вне расписания; если опрос уже идёт, ждёт его завершения. */
  refresh(): Promise<void>;
  /**
   * Останавливает команду сессии вместе с её группой: `SIGTERM`, через `killAfterMs` — `SIGKILL`, если жив
   * хоть один из тех, кто был в группе. pid клиента сам ничего не разрешает: перед `SIGTERM` свежий опрос
   * должен показать его корнем останавливаемой команды именно этой сессии, перед `SIGKILL` — в группе
   * прежний процесс (пока он жив, номер группы не переиспользуется). `elapsed` — что видел клиент: процесс
   * моложе — уже другой. `false` — сигнала не было или исход неизвестен.
   */
  stopCommand(ref: SessionRef, pid: number, elapsed?: string): Promise<boolean>;
  /** Останавливает опрос, снимает таймер и всех подписчиков. */
  stop(): void;
}

/**
 * Опрашивает `ps` одним вызовом на тик и рассылает подписчикам снимок процессов-команд их PTY.
 * Таймер один на всех и только пока есть подписчики: последний ушёл — таймер снят.
 */
export function createProcessMonitor(deps: ProcessMonitorDeps): ProcessMonitor {
  const spawnFn = deps.spawn ?? spawn;
  const intervalMs = deps.intervalMs ?? POLL_INTERVAL_MS;
  const timeoutMs = deps.timeoutMs ?? PS_TIMEOUT_MS;
  const killAfterMs = deps.killAfterMs ?? KILL_AFTER_MS;
  const kill = deps.kill ?? process.kill.bind(process);

  const listeners = new Map<string, Map<Listener, SessionRef>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Идущий опрос по расписанию: второго такого параллельно не бывает (остановка команды спрашивает `ps` сама). */
  let inFlight: Promise<void> | null = null;

  const subscriberCount = (): number => {
    let total = 0;
    for (const perRef of listeners.values()) total += perRef.size;
    return total;
  };

  function clearTimer(): void {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  }

  /**
   * Следующий тик ставится только когда нет ни таймера, ни идущего опроса и есть подписчики: цепочка
   * одна, пауза отсчитывается от конца опроса.
   */
  function schedule(): void {
    if (timer !== null || inFlight !== null || subscriberCount() === 0) return;
    timer = setTimeout(() => {
      timer = null;
      void pollNow();
    }, intervalMs);
    timer.unref?.();
  }

  /** Опрос сейчас: идущий не дублируется, ожидающий тик заменяется. */
  function pollNow(): Promise<void> {
    if (inFlight !== null) return inFlight;
    clearTimer();
    inFlight = poll()
      .catch((error: unknown) => {
        deps.log.warn('монитор процессов: опрос упал', { error: String(error) });
      })
      .finally(() => {
        inFlight = null;
        schedule();
      });
    return inFlight;
  }

  /**
   * Запускает `ps` и возвращает его вывод; сбой, таймаут или ненулевой код — `null`, а не
   * исключение и не пустая строка: пустой вывод означал бы «процессов нет» (решение 6 плана).
   * `LC_ALL=C`: в локали ru_RU `%cpu` приходит как `0,4`, и число не разбирается.
   */
  function runPs(args: readonly string[]): Promise<string | null> {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawnFn('ps', [...args], {
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, LC_ALL: 'C' },
        });
      } catch (error) {
        deps.log.warn('монитор процессов: не удалось запустить ps', { error: String(error) });
        resolve(null);
        return;
      }

      let settled = false;
      const settle = (text: string | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(psTimer);
        resolve(text);
      };
      const psTimer = setTimeout(() => {
        child.kill();
        deps.log.warn('монитор процессов: ps не ответил вовремя', { timeoutMs });
        settle(null);
      }, timeoutMs);

      let output = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        output += chunk;
      });
      child.on('error', (error) => {
        deps.log.warn('монитор процессов: ps завершился с ошибкой', { error: error.message });
        settle(null);
      });
      child.on('close', (code) => {
        if (code === 0) settle(output);
        else {
          deps.log.warn('монитор процессов: ps вернул ненулевой код', { code });
          settle(null);
        }
      });
    });
  }

  /**
   * Какие из верхних оболочек Claude — команды инструмента Bash. Вывод этого `ps` несёт argv: из него
   * берётся только pid. `null` — ответа нет.
   */
  async function markedPids(candidates: readonly number[]): Promise<Set<number> | null> {
    if (candidates.length === 0) return new Set();
    // Свой pid в списке: `ps -p` без единого живого процесса выходит с кодом 1, что неотличимо от сбоя.
    const output = await runPs([...PS_ARGV_ARGS, [process.pid, ...candidates].join(',')]);
    if (output === null) return null;
    const marked = new Set<number>();
    for (const line of output.split('\n')) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (match && CLAUDE_COMMAND.test(match[2] as string)) marked.add(Number(match[1]));
    }
    return marked;
  }

  /** Свежая таблица процессов; `null` — `ps` не ответил. */
  async function psRows(): Promise<PsRow[] | null> {
    const output = await runPs(PS_ARGS);
    return output === null ? null : parsePsRows(output);
  }

  /**
   * Свежий опрос: команды каждой из `wanted` по ключу сессии, `null` — данных нет. PTY перечитываются после
   * `ps`: вышедший, пока он шёл, в ответ не попадает.
   */
  async function collect(wanted: (handle: PtyHandle) => boolean): Promise<Array<{ handle: PtyHandle; commands: Command[] | null }>> {
    const rows = await psRows();
    if (rows === null) return deps.livePtys().filter(wanted).map((handle) => ({ handle, commands: null }));

    const childrenOf = childrenByParent(rows);
    const candidates = deps.livePtys()
      .filter((handle) => wanted(handle) && isClaudeFamily(handle.provider))
      .flatMap((handle) => commandRoots(childrenOf, handle.pid, handle.provider).map((row) => row.pid));
    const marked = await markedPids(candidates);

    return deps.livePtys().filter(wanted).map((handle) => {
      let roots = commandRoots(childrenOf, handle.pid, handle.provider);
      if (isClaudeFamily(handle.provider) && roots.length > 0) {
        if (marked === null) return { handle, commands: null };
        roots = roots.filter((row) => marked.has(row.pid));
      }
      const cliGroup = rows.find((row) => row.pid === handle.pid)?.pgid;
      const commands = roots
        .map((row) => ({
          process: describeCommand(childrenOf, row, handle.pid, cliGroup),
          members: new Set(rows.filter((other) => other.pgid === row.pid).map(memberKey)),
        }))
        .sort((a, b) => a.process.pid - b.process.pid);
      return { handle, commands };
    });
  }

  const subscribed = (handle: PtyHandle): boolean => (listeners.get(refKey(handle.ref))?.size ?? 0) > 0;

  async function poll(): Promise<void> {
    if (!deps.livePtys().some(subscribed)) return;

    for (const { handle, commands } of await collect(subscribed)) {
      const snapshot: ProcessSnapshot | null =
        commands === null
          ? null
          : { processes: commands.map((command) => command.process), approximate: handle.provider === 'codex' };
      for (const [listener, ref] of Array.from(listeners.get(refKey(handle.ref)) ?? [])) listener(ref, snapshot);
    }
  }

  /** Команды сессии по свежему опросу; `null` — PTY нет или `ps` не ответил, и сигналить не по чему. */
  async function commandsNow(ref: SessionRef): Promise<Command[] | null> {
    const key = refKey(ref);
    const [found] = await collect((handle) => refKey(handle.ref) === key);
    return found?.commands ?? null;
  }

  /** Сигнал всей группе команды. `ESRCH` — она уже вышла, это успех. */
  function signalGroup(pid: number, signal: NodeJS.Signals): boolean {
    try {
      kill(-pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return true;
      deps.log.warn('монитор процессов: сигнал команде не отправлен', { pid, signal, code });
      return false;
    }
  }

  async function terminate(ref: SessionRef, pid: number, elapsed: string | undefined): Promise<boolean> {
    const target = (await commandsNow(ref))?.find((command) => command.process.pid === pid);
    if (target === undefined || !target.process.stoppable) return false;
    // Непонятный `elapsed` даёт `NaN` и тоже отказ.
    if (elapsed !== undefined && !(elapsedSeconds(target.process.elapsed) >= elapsedSeconds(elapsed))) return false;
    if (!signalGroup(pid, 'SIGTERM')) return false;

    await new Promise<void>((resolve) => setTimeout(resolve, killAfterMs));
    // Не только корень: оболочка выходит по `SIGTERM`, а потомок может его не слушать.
    const rows = await psRows();
    if (rows === null) return false;
    const survived = rows.some((row) => row.pgid === pid && target.members.has(memberKey(row)));
    return !survived || signalGroup(pid, 'SIGKILL');
  }

  return {
    subscribe(ref, listener) {
      const key = refKey(ref);
      let perRef = listeners.get(key);
      if (perRef === undefined) {
        perRef = new Map();
        listeners.set(key, perRef);
      }
      perRef.set(listener, ref);
      schedule();

      return () => {
        const current = listeners.get(key);
        if (current !== undefined) {
          current.delete(listener);
          if (current.size === 0) listeners.delete(key);
        }
        if (subscriberCount() === 0) clearTimer();
      };
    },

    refresh: () => pollNow(),

    async stopCommand(ref, pid, elapsed) {
      const stopped = await terminate(ref, pid, elapsed);
      // Идущий опрос начат до сигнала: сначала дождаться его, потом взять новый.
      await inFlight;
      await pollNow();
      return stopped;
    },

    stop() {
      clearTimer();
      listeners.clear();
    },
  };
}
