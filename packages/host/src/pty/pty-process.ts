/**
 * Тонкая обёртка над node-pty (`packages/tui/src/pty/pty-session.ts` — тот же
 * приём): изолирует остальной хост от конкретной библиотеки и даёт интерфейс,
 * который проще подменить в тестах. Разбор потока байтов сюда не входит — это
 * забота `screen.ts` (@xterm/headless), план, кусок 1.6.
 */

import { closeSync, fstatSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node-pty';
import type { IPty } from 'node-pty';
import { reapOwnSandbox } from './own-reaper.js';
import type { OwnReapResult } from './own-reaper.js';

export interface PtyLaunch {
  /** Host-owned process boundary: input only through the conversation or local permission writer. */
  guest?: true;
  /** Interactive stock Kimi shared by the host sender and native Terminal. */
  kimiNative?: boolean;
  /** Native Grok TUI, only after the host has released its ACP owner. */
  grokTerminal?: true;
  grokTerminalReady?: () => boolean;
  /**
   * Остановка бьёт по всей группе процессов терминала, а на выходе ведущего группу добивает `SIGKILL` (как у Grok). Сессия
   * `own` (Р10 спеки agents v2): иначе её дочерний процесс пережил бы остановку и менял копию во время захвата. Процесс,
   * ушедший в свою группу или сессию (`setsid`, `detached`), этим не останавливается: он остаётся в песочнице, но живёт
   * дальше — захват поэтому не опирается на то, что копию после остановки никто не трогает.
   */
  killGroup?: true;
  /** Последняя сверка рабочей папки вплотную к созданию процесса; бросает — процесса не будет. */
  verifyCwd?: (cwd: string) => void;
  /**
   * Метка запуска общей песочницы `own` (`RUN_SERVICE`, `dev.parley.own.<id>`, Р9 спеки own-sandbox). Задана — после
   * выхода ведущего и `killGroup` хост добивает помощником процессы этой песочницы, ушедшие из группы (`setsid`,
   * ppid 1), и только потом сообщает о выходе: итог — в `ExitInfo.reap`. Заполняет запуск общей песочницы (12.4).
   */
  ownSandboxRunService?: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /**
   * Id провайдера в реестре (`claude`, `codex`, …). Процессу он не нужен — он нужен хосту: у `codex`
   * состояние приходит из потока терминала (`codex-terminal.ts`), а ввод идёт своим порядком
   * (`codex-input.ts`). Не задан — обычный агент, состояние которого ведут хуки.
   */
  provider?: string;
  /** A structured provider can register its already-open process with the session lifecycle. */
  process?: PtyProcess;
}

export interface ExitInfo {
  exitCode: number;
  signal: number | null;
  /** Итог добивания песочницы запуска (`PtyLaunch.ownSandboxRunService`); сбой помощника остановку не роняет. */
  reap?: OwnReapResult;
}

export interface PtyProcess {
  pid: number;
  /**
   * Процесс зарегистрирован без настоящего экрана (структурированный гостевой адаптер): байтов терминала нет,
   * OSC-сигналов не будет — хост не должен ждать их срок экрана старта. Настоящий PTY этой метки не имеет.
   */
  headless?: true;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: NodeJS.Signals): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (exit: ExitInfo) => void): () => void;
}

/** Открытые этим процессом ведущие концы терминалов (macOS): у них общий с `/dev/ptmx` номер драйвера. */
function openMasters(): number[] {
  const driver = (rdev: number): number => rdev >>> 24;
  const ptmx = driver(statSync('/dev/ptmx').rdev);
  return readdirSync('/dev/fd').map(Number).filter((fd) => {
    try {
      const stat = fstatSync(fd);
      return stat.isCharacterDevice() && driver(stat.rdev) === ptmx;
    } catch {
      // Каталог `/dev/fd` перечисляет и свой дескриптор, уже закрытый.
      return false;
    }
  });
}

/**
 * node-pty 1.1.0 на macOS при каждом запуске открывает лишний терминал и не закрывает его (`pty_posix_spawn` в
 * `src/unix/pty.cc`: цикл `count > 0` пропускает `low_fds[0]`), а терминалов на весь Mac 511. Запуск синхронный, поэтому
 * лишний — тот, что появился за время вызова и не принадлежит запущенному процессу. Исправят в node-pty — закрывать будет нечего.
 */
function spawnWithoutLeak(...args: Parameters<typeof spawn>): IPty {
  if (process.platform !== 'darwin') return spawn(...args);
  let before: Set<number>;
  try {
    before = new Set(openMasters());
  } catch {
    // Не знаем, что было открыто, — закрывать нельзя: среди них терминалы живых сессий.
    return spawn(...args);
  }
  const closeExtra = (own?: number): void => {
    try {
      for (const fd of openMasters()) if (!before.has(fd) && fd !== own) closeSync(fd);
    } catch {
      // Не закрыли — потерян один терминал, а сессия работает.
    }
  };
  let pty: IPty;
  try {
    pty = spawn(...args);
  } catch (error) {
    closeExtra();
    throw error;
  }
  // Поле не описано в типах node-pty. Нет его — не отличить лишний терминал от терминала этой сессии: не закрываем ничего.
  const { fd } = pty as unknown as { fd?: unknown };
  if (typeof fd === 'number') closeExtra(fd);
  return pty;
}

/** Запускает процесс в псевдотерминале с заданным стартовым размером. */
export function spawnPty(launch: PtyLaunch, size: { cols: number; rows: number }): PtyProcess {
  const pty = spawnWithoutLeak(launch.command, launch.args, {
    name: 'xterm-256color',
    cols: size.cols,
    rows: size.rows,
    cwd: launch.cwd,
    // `PtyLaunch.env` собирает вызывающая сторона (agentEnv, П0) — здесь только
    // приведение типа: node-pty не принимает `undefined` в значениях, а
    // `NodeJS.ProcessEnv` их допускает.
    env: launch.env as Record<string, string>,
  });

  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(exit: ExitInfo) => void>();
  // После выхода ведущего его pid и группа больше не наши: сигнал, пришедший во время добивания (stop шлёт SIGKILL
  // по сроку), ушёл бы уже чужой группе с тем же номером.
  let exited = false;

  pty.onData((data) => {
    for (const listener of dataListeners) listener(data);
  });

  function killGroup(signal: NodeJS.Signals): boolean {
    if ((launch.grokTerminal !== true && launch.killGroup !== true) || process.platform === 'win32' || pty.pid <= 0) return false;
    try {
      process.kill(-pty.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  pty.onExit(({ exitCode, signal }) => {
    // Native Terminal can leave its private leader or MCP child in the PTY process group; so can an `own` agent.
    killGroup('SIGKILL');
    exited = true;
    const info: ExitInfo = { exitCode, signal: signal ?? null };
    const deliver = (exit: ExitInfo): void => {
      for (const listener of exitListeners) listener(exit);
    };
    if (launch.ownSandboxRunService === undefined) {
      deliver(info);
      return;
    }
    // Процессы песочницы вне группы терминала: о выходе сообщаем после добивания, чтобы захват копии шёл без них.
    void reapOwnSandbox(launch.ownSandboxRunService).then(
      (reap) => deliver({ ...info, reap }),
      (error: unknown) => deliver({ ...info, reap: { ok: false, error: String(error) } }),
    );
  });

  return {
    get pid() {
      return pty.pid;
    },

    write(data) {
      pty.write(data);
    },

    resize(cols, rows) {
      try {
        pty.resize(cols, rows);
      } catch {
        // Процесс мог умереть между проверкой вызывающей стороны и этим
        // вызовом (EBADF на закрытом fd) — событие exit придёт своим чередом.
      }
    },

    kill(signal) {
      if (exited) return;
      try {
        if (!killGroup(signal ?? 'SIGHUP')) pty.kill(signal);
      } catch {
        // См. resize() выше: гонка с уже завершившимся процессом — не ошибка.
      }
    },

    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },

    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
  };
}
