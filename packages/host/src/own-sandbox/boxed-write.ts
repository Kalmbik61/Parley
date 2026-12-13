/**
 * Писатель живого запуска `own` (задача 12.9): файл в `state` или копии пишет отдельный процесс под профилем этого же запуска.
 * Хост сам туда не пишет: агент мог подставить ссылку, а под профилем она никуда не уведёт — наружу запись закрыта ядром.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { SANDBOX_EXEC, type OwnSandbox } from '@parley/core';

/** Писатель управляется за десятки миллисекунд. Дольше он стоит, только если агент подставил канал вместо файла. */
export const BOXED_WRITE_MS = 3_000;

/** Сначала временный файл, затем замена: читатель видит прежний файл или новый. Содержимое то же — файл не тронут. `$3` — права. */
const SCRIPT = `umask 077; /bin/cat > "$2" || exit 1
if /usr/bin/cmp -s "$2" "$1"; then exec /bin/rm -f "$2"; fi
/bin/chmod "$3" "$2" && exec /bin/mv -fh "$2" "$1"`;

export interface BoxedWriter {
  /** Пишет файл; не вышло или вышло время — ошибка. Записи идут по одной. */
  write(file: { target: string; text: string; mode?: number }): Promise<void>;
  /** Запуск кончился: идущая запись обрывается, новых нет. */
  stop(): void;
}

export function createBoxedWriter(sandbox: OwnSandbox, timeoutMs = BOXED_WRITE_MS): BoxedWriter {
  // Параметры `sandbox-exec` запуска: от профиля до программы. Терминала у писателя нет, а имя в профиле обязательно.
  const from = sandbox.argv.indexOf('-f');
  const params = [...sandbox.argv.slice(from, sandbox.argv.indexOf('/bin/sh', from)), '-D', 'TTY=/dev/null'];
  let queue: Promise<unknown> = Promise.resolve();
  let running: (() => void) | undefined;
  let stopped = false;

  const run = (file: { target: string; text: string; mode?: number }): Promise<void> => new Promise((resolve, reject) => {
    if (stopped) return reject(new Error('the run is over'));
    const next = path.join(sandbox.state, `.${randomBytes(8).toString('hex')}.next`);
    const child = spawn(SANDBOX_EXEC, [...params, '/bin/sh', '-c', SCRIPT, 'sh', file.target, next, (file.mode ?? 0o600).toString(8)], {
      cwd: '/', env: { PATH: '/usr/bin:/bin' }, detached: true, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const kill = (): void => { try { if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL'); } catch { /* уже вышел */ } };
    const timer = setTimeout(kill, timeoutMs);
    running = kill;
    const end = (problem: string | null): void => {
      clearTimeout(timer);
      running = undefined;
      if (problem === null) resolve(); else reject(new Error(`the file was not written into the sandbox: ${problem}`));
    };
    child.once('error', (error) => end((error as NodeJS.ErrnoException).code ?? 'not started'));
    child.once('exit', (code, signal) => end(code === 0 ? null : signal === null ? `exit ${code}` : 'timed out or stopped'));
    child.stdin.on('error', () => { /* о сбое скажет код выхода */ });
    child.stdin.end(file.text);
  });

  return {
    write(file) {
      const result = queue.then(() => run(file));
      queue = result.catch(() => {});
      return result;
    },
    stop() {
      stopped = true;
      running?.();
    },
  };
}
