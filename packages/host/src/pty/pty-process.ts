/**
 * Тонкая обёртка над node-pty (`packages/tui/src/pty/pty-session.ts` — тот же
 * приём): изолирует остальной хост от конкретной библиотеки и даёт интерфейс,
 * который проще подменить в тестах. Разбор потока байтов сюда не входит — это
 * забота `screen.ts` (@xterm/headless), план, кусок 1.6.
 */

import { spawn } from 'node-pty';
import type { IPty } from 'node-pty';

export interface PtyLaunch {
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
}

export interface PtyProcess {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: NodeJS.Signals): void;
  onData(listener: (data: string) => void): () => void;
  onExit(listener: (exit: ExitInfo) => void): () => void;
}

/** Запускает процесс в псевдотерминале с заданным стартовым размером. */
export function spawnPty(launch: PtyLaunch, size: { cols: number; rows: number }): PtyProcess {
  const pty: IPty = spawn(launch.command, launch.args, {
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
    const info: ExitInfo = { exitCode, signal: signal ?? null };
    for (const listener of exitListeners) listener(info);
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
